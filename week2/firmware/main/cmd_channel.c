// cmd_channel.c — 板端轮询指令接口，执行 collect_once 并回传带 request_id 的新观测。
// 沿用 week1 的 uploader / 传感器驱动，不重写底层通信协议。
#include "cmd_channel.h"
#include "uploader.h"
#include "wifi_sta.h"
#include "ntp_time.h"
#include "chip_temp.h"
#include "esp_log.h"
#include "esp_http_client.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "cJSON.h"
#include <string.h>
#include <stdio.h>

static const char *TAG = "CMD";

static volatile bool s_pause_periodic = false;
static uint32_t s_sample_seq = 0;
static char s_boot_id[24];
static char s_pull_url[192];
static char s_base[160];
static cmd_read_temp_fn s_read_temp = NULL;

bool cmd_periodic_paused(void) { return s_pause_periodic; }
uint32_t cmd_next_sample_seq(void) { return ++s_sample_seq; }
const char *cmd_boot_id(void) { return s_boot_id; }

void cmd_bind_temp_reader(cmd_read_temp_fn fn) { s_read_temp = fn; }

static void derive_base(void)
{
    const char *ing = CONFIG_W2_INGEST_URL;
#if !defined(CONFIG_W2_INGEST_URL)
    ing = "http://127.0.0.1:3001/api/ingest";
#endif
    const char *suffix = strstr(ing, "/api/ingest");
    size_t n = suffix ? (size_t)(suffix - ing) : strlen(ing);
    while (n > 0 && ing[n - 1] == '/') n--;
    if (n >= sizeof s_base) n = sizeof s_base - 1;
    memcpy(s_base, ing, n);
    s_base[n] = 0;
    snprintf(s_pull_url, sizeof s_pull_url, "%s/api/cmd/pull?device=%s",
             s_base, wifi_sta_get_device_id());
}

static esp_err_t http_json(const char *url, const char *body, char *resp, size_t resp_n)
{
    esp_http_client_config_t cfg = {
        .url = url,
        .timeout_ms = 6000,
        .keep_alive_enable = true,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) return ESP_FAIL;
    esp_http_client_set_method(c, body ? HTTP_METHOD_POST : HTTP_METHOD_GET);
    if (body) {
        esp_http_client_set_header(c, "Content-Type", "application/json");
        esp_http_client_set_post_field(c, body, strlen(body));
    }
    esp_err_t err = esp_http_client_perform(c);
    int code = esp_http_client_get_status_code(c);
    if (err == ESP_OK && resp && resp_n && !body) {
        int n = esp_http_client_read(c, resp, (int)resp_n - 1);
        if (n < 0) n = 0;
        resp[n] = 0;
    }
    esp_http_client_cleanup(c);
    if (err != ESP_OK || code < 200 || code >= 300) {
        ESP_LOGW(TAG, "HTTP %s -> err=%s code=%d", url, esp_err_to_name(err), code);
        return ESP_FAIL;
    }
    return ESP_OK;
}

static void post_json(const char *path, const char *body)
{
    char url[224];
    snprintf(url, sizeof url, "%s%s", s_base, path);
    uploader_post(url, body, (int)strlen(body));
}

static void ingest_with_request(const char *request_id)
{
    int64_t ts = ntp_time_now_ms();
    if (ts <= 0) {
        ESP_LOGW(TAG, "NTP not ready, cannot collect");
        return;
    }
    uint32_t seq = cmd_next_sample_seq();
    float temp = 0;
    if (s_read_temp) s_read_temp(&temp);
    else chip_temp_read(&temp);

    char body[768];
    int n = snprintf(body, sizeof body,
        "{\"device_id\":\"%s\",\"ts_ms\":%lld,\"sensor\":\"chip_temp\","
        "\"ax\":null,\"ay\":null,\"az\":null,"
        "\"gx\":null,\"gy\":null,\"gz\":null,"
        "\"temp_c\":%.2f,"
        "\"request_id\":\"%s\",\"sample_ts_ms\":%lld,"
        "\"sample_seq\":%u,\"boot_id\":\"%s\"}",
        wifi_sta_get_device_id(), (long long)ts, temp,
        request_id ? request_id : "",
        (long long)ts, seq, s_boot_id);
    ESP_LOGI(TAG, "COLLECT %s", body);
    uploader_post(CONFIG_W2_INGEST_URL, body, n);
}

static void handle_pull_response(const char *resp)
{
    cJSON *root = cJSON_Parse(resp);
    if (!root) return;
    cJSON *pause = cJSON_GetObjectItem(root, "pause_periodic");
    if (cJSON_IsBool(pause)) s_pause_periodic = cJSON_IsTrue(pause);

    cJSON *cmd = cJSON_GetObjectItem(root, "command");
    if (!cJSON_IsObject(cmd)) {
        cJSON_Delete(root);
        return;
    }
    cJSON *rid = cJSON_GetObjectItem(cmd, "request_id");
    const char *request_id = cJSON_IsString(rid) ? rid->valuestring : NULL;
    if (!request_id) {
        cJSON_Delete(root);
        return;
    }
    ESP_LOGI(TAG, "PULL request_id=%s pause=%d", request_id, (int)s_pause_periodic);

    char body[200];
    snprintf(body, sizeof body,
             "{\"device_id\":\"%s\",\"request_id\":\"%s\"}",
             wifi_sta_get_device_id(), request_id);
    post_json("/api/cmd/ack", body);

    ingest_with_request(request_id);
    cJSON_Delete(root);
}

static void cmd_task(void *arg)
{
    (void)arg;
    snprintf(s_boot_id, sizeof s_boot_id, "b%08x%04x",
             (unsigned)esp_random(), (unsigned)(esp_timer_get_time() & 0xffff));
    derive_base();
    ESP_LOGI(TAG, "poll %s boot_id=%s", s_pull_url, s_boot_id);

    char resp[1024];
    while (1) {
        memset(resp, 0, sizeof resp);
        if (http_json(s_pull_url, NULL, resp, sizeof resp) == ESP_OK) {
            handle_pull_response(resp);
        }
        vTaskDelay(pdMS_TO_TICKS(CONFIG_W2_CMD_POLL_MS));
    }
}

void cmd_task_start(void)
{
    if (!s_boot_id[0]) {
        snprintf(s_boot_id, sizeof s_boot_id, "b%08x%04x",
                 (unsigned)esp_random(), (unsigned)(esp_timer_get_time() & 0xffff));
    }
    derive_base();
    xTaskCreate(cmd_task, "cmd_task", 6144, NULL, 5, NULL);
}
