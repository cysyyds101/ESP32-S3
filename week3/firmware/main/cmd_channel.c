// Week2 cmd_channel — 板端 GET /api/cmd/pull 领取 collect_once，
// ack 后现场采样，POST /api/ingest 带 request_id / sample_ts_ms / sample_seq / boot_id。
// 完成条件由服务端强制；本文件只保证「新采样 + 全链路带 request_id」。
#include "cmd_channel.h"
#include "uploader.h"
#include "wifi_sta.h"
#include "ntp_time.h"
#include "chip_temp.h"
#include "esp_log.h"
#include "esp_http_client.h"
#include "device_auth.local.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_random.h"
#include "esp_netif.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <string.h>
#include <stdio.h>
#include <stdlib.h>

// 取出 JSON 字符串字段的值（无 cJSON：IDF v6 不再提供 json 组件）。
// 只处理 pull 响应这类扁平/一层对象，够用且不引入依赖。
static int json_get_string(const char *json, const char *key, char *out, size_t out_n)
{
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return 0;
    p = strchr(p + strlen(pat), ':');
    if (!p) return 0;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '"') return 0;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < out_n) {
        if (*p == '\\' && p[1]) p++;
        out[i++] = *p++;
    }
    out[i] = 0;
    return i > 0;
}

static int json_get_bool(const char *json, const char *key, int *out)
{
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return 0;
    p = strchr(p + strlen(pat), ':');
    if (!p) return 0;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (strncmp(p, "true", 4) == 0) { *out = 1; return 1; }
    if (strncmp(p, "false", 5) == 0) { *out = 0; return 1; }
    return 0;
}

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
    const char *ing = CONFIG_W1_INGEST_URL;
    const char *suffix = strstr(ing, "/api/ingest");
    size_t n = suffix ? (size_t)(suffix - ing) : strlen(ing);
    while (n > 0 && ing[n - 1] == '/') n--;
    if (n >= sizeof s_base) n = sizeof s_base - 1;
    memcpy(s_base, ing, n);
    s_base[n] = 0;
    snprintf(s_pull_url, sizeof s_pull_url, "%s/api/cmd/pull?device=%s",
             s_base, wifi_sta_get_device_id());
}

static bool net_ready(void)
{
    esp_netif_ip_info_t ip = wifi_sta_ip();
    return ip.ip.addr != 0;
}

typedef struct {
    char *buf;
    size_t cap;
    size_t len;
} pull_buf_t;

static esp_err_t pull_on_data(esp_http_client_event_t *e)
{
    if (e->event_id == HTTP_EVENT_ON_DATA && e->user_data && e->data_len > 0) {
        pull_buf_t *b = (pull_buf_t *)e->user_data;
        size_t room = b->cap - 1 - b->len;
        size_t n = (size_t)e->data_len < room ? (size_t)e->data_len : room;
        memcpy(b->buf + b->len, e->data, n);
        b->len += n;
        b->buf[b->len] = 0;
    }
    return ESP_OK;
}

static esp_err_t http_get_json(const char *url, char *resp, size_t resp_n)
{
    pull_buf_t pb = { .buf = resp, .cap = resp_n, .len = 0 };
    if (resp && resp_n) resp[0] = 0;
    esp_http_client_config_t cfg = {
        .url = url,
        .timeout_ms = 5000,
        .keep_alive_enable = true,
        .event_handler = pull_on_data,
        .user_data = &pb,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (c) device_http_auth(c);
    if (!c) return ESP_FAIL;
    esp_http_client_set_method(c, HTTP_METHOD_GET);
    esp_err_t err = esp_http_client_perform(c);
    int code = esp_http_client_get_status_code(c);
    esp_http_client_cleanup(c);
    ESP_LOGI(TAG, "GET pull code=%d len=%u body=%s", code, (unsigned)pb.len, resp ? resp : "");
    if (err != ESP_OK || code < 200 || code >= 300) {
        ESP_LOGW(TAG, "GET %s -> err=%s code=%d", url, esp_err_to_name(err), code);
        return ESP_FAIL;
    }
    return ESP_OK;
}

static void post_path(const char *path, const char *body)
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

    char body[800];
    int n = snprintf(body, sizeof body,
        "{\"device_id\":\"%s\",\"ts_ms\":%lld,\"sensor\":\"chip_temp\","
        "\"ax\":null,\"ay\":null,\"az\":null,"
        "\"gx\":null,\"gy\":null,\"gz\":null,"
        "\"temp_c\":%.2f,"
        "\"request_id\":\"%s\",\"sample_ts_ms\":%lld,"
        "\"sample_seq\":%u,\"boot_id\":\"%s\"}",
        wifi_sta_get_device_id(), (long long)ts, temp,
        request_id ? request_id : "",
        (long long)ts, (unsigned)seq, s_boot_id);
    ESP_LOGI(TAG, "COLLECT %s", body);
    uploader_post(CONFIG_W1_INGEST_URL, body, n);
}

static void handle_pull_response(const char *resp)
{
    int pause = 0;
    if (json_get_bool(resp, "pause_periodic", &pause)) {
        s_pause_periodic = pause != 0;
    }

    char request_id[80];
    if (!json_get_string(resp, "request_id", request_id, sizeof request_id)) {
        ESP_LOGI(TAG, "no request_id in pull (command empty)");
        return; // command: null
    }
    ESP_LOGI(TAG, "PULL request_id=%s pause=%d", request_id, (int)s_pause_periodic);

    char body[200];
    snprintf(body, sizeof body,
             "{\"device_id\":\"%s\",\"request_id\":\"%s\"}",
             wifi_sta_get_device_id(), request_id);
    post_path("/api/cmd/ack", body);

    ingest_with_request(request_id);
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
        if (net_ready()) {
            memset(resp, 0, sizeof resp);
            if (http_get_json(s_pull_url, resp, sizeof resp) == ESP_OK) {
                handle_pull_response(resp);
            }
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
