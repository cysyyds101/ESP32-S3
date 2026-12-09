// Tiny HTTP POSTer using esp_http_client. Failures are logged only and never
// block the sampling loop. No auth (use a reverse proxy or move to mTLS in week 2).
//
// 两条实测结论（2026-09-11 在 COM4 上用 esp_timer 埋点量出来的）：
//
// 1) 采样任务和摄像头任务**不会**互相抢锁 —— 30s 日志里 `lock` 几乎全是 0ms。
//    所以那把互斥锁只作兜底，不是瓶颈。
//
// 2) 真正的开销是**每次 POST 都新建 TCP 连接**。keep_alive_enable 默认是 false，
//    于是每发一次就要付 SYN + 请求/响应 ≈ 2 个 RTT，在拥挤的 2.4G 空口上
//    实测 128ms ~ 2165ms、平均 ~640ms（服务端只花 12ms，差值全在空口）。
//    → JSON 上报改成复用同一个 esp_http_client 长连接，只付 1 个 RTT。
//      （服务端是 Node，keepAliveTimeout 默认 5s；我们 1s 一次，连接一直是热的。
//        万一被对端关掉，下面的重连分支会重建再试一次。）
#include "uploader.h"
#include "esp_http_client.h"
#include "device_auth.local.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "esp_timer.h"
#include <string.h>

static const char *TAG = "UP";

static SemaphoreHandle_t s_tx_lock;

// 复用的长连接（只给 JSON 用；JPEG 帧另起临时连接，避免大 body 污染长连接）
static esp_http_client_handle_t s_json_client;
static char s_json_url[192];

void uploader_init(void)
{
    if (!s_tx_lock) s_tx_lock = xSemaphoreCreateMutex();
}

static void tx_lock(void)
{
    if (s_tx_lock) xSemaphoreTake(s_tx_lock, portMAX_DELAY);
}

static void tx_unlock(void)
{
    if (s_tx_lock) xSemaphoreGive(s_tx_lock);
}

static esp_err_t _evt(esp_http_client_event_t *e)
{
    if (e->event_id == HTTP_EVENT_ON_DATA)
        ESP_LOGD(TAG, "resp %.*s", e->data_len, (char *)e->data);
    return ESP_OK;
}

static void json_client_drop(void)
{
    if (s_json_client) {
        esp_http_client_cleanup(s_json_client);
        s_json_client = NULL;
    }
    s_json_url[0] = '\0';
}

// 拿到（或建好）指向 url 的长连接客户端。url 变了就重建。
static esp_http_client_handle_t json_client_for(const char *url)
{
    if (s_json_client && strcmp(s_json_url, url) == 0) return s_json_client;
    json_client_drop();

    esp_http_client_config_t cfg = {
        .url = url,
        .event_handler = _evt,
        .timeout_ms = 6000,
        .keep_alive_enable = true,   // 复用 TCP 连接，省掉每次握手的 RTT
    };
    s_json_client = esp_http_client_init(&cfg);
    if (s_json_client) device_http_auth(s_json_client);
    if (s_json_client) {
        strncpy(s_json_url, url, sizeof s_json_url - 1);
        s_json_url[sizeof s_json_url - 1] = '\0';
    }
    return s_json_client;
}

static esp_err_t json_send(esp_http_client_handle_t c, const char *body, int len)
{
    esp_http_client_set_method(c, HTTP_METHOD_POST);
    esp_http_client_set_header(c, "Content-Type", "application/json");
    esp_http_client_set_post_field(c, body, len);
    return esp_http_client_perform(c);
}

void uploader_post(const char *url, const char *body, int len)
{
    int64_t t_wait = esp_timer_get_time();
    tx_lock();
    int64_t t_send = esp_timer_get_time();

    esp_http_client_handle_t c = json_client_for(url);
    if (!c) { ESP_LOGE(TAG, "init fail"); tx_unlock(); return; }

    esp_err_t err = json_send(c, body, len);
    int code = esp_http_client_get_status_code(c);

    // 长连接被对端关掉（服务端重启 / keepAliveTimeout 到期）时重建，再试一次。
    if (err != ESP_OK) {
        json_client_drop();
        c = json_client_for(url);
        if (c) {
            err = json_send(c, body, len);
            code = esp_http_client_get_status_code(c);
        }
    }
    int64_t t_end = esp_timer_get_time();

    int wait_ms = (int)((t_send - t_wait) / 1000);
    int send_ms = (int)((t_end - t_send) / 1000);
    if (err != ESP_OK || code != 200) {
        ESP_LOGW(TAG, "POST %s -> err=%s code=%d (lock %dms, send %dms)",
                 url, esp_err_to_name(err), code, wait_ms, send_ms);
        json_client_drop();          // 状态可能已经脏了，下一轮重新握手
    } else {
        ESP_LOGI(TAG, "POST %d (lock %dms, send %dms)", code, wait_ms, send_ms);
    }
    tx_unlock();
}

// ------------------------------------------------------------- JPEG 帧 ----

static int jpeg_post_once(const char *url, const uint8_t *data, size_t len)
{
    esp_http_client_config_t cfg = {
        .url = url,
        .event_handler = _evt,
        // 一帧 QVGA JPEG 只有几 KB，但空口挤的时候 4s 会不够，给 10s。
        .timeout_ms = 10000,
        // 帧是 5s 一张，连接留着也凉了，直接短连接更省事。
        .keep_alive_enable = false,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (c) device_http_auth(c);
    if (!c) { ESP_LOGE(TAG, "init fail"); return -1; }

    esp_http_client_set_method(c, HTTP_METHOD_POST);
    esp_http_client_set_header(c, "Content-Type", "image/jpeg");
    esp_http_client_set_post_field(c, (const char *)data, (int)len);

    esp_err_t err = esp_http_client_perform(c);
    int code = esp_http_client_get_status_code(c);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "POST frame %u B -> err=%s", (unsigned)len, esp_err_to_name(err));
        esp_http_client_cleanup(c);
        return -1;
    }
    esp_http_client_cleanup(c);
    return code;
}

int uploader_post_jpeg(const char *url, const uint8_t *data, size_t len)
{
    tx_lock();
    int code = jpeg_post_once(url, data, len);
    if (code != 200) {
        // 一次重试。EAGAIN/超时多为瞬时拥塞，隔 400ms 再试基本能过。
        vTaskDelay(pdMS_TO_TICKS(400));
        code = jpeg_post_once(url, data, len);
    }
    tx_unlock();

    if (code == 200) ESP_LOGI(TAG, "POST frame %u B -> 200", (unsigned)len);
    else             ESP_LOGW(TAG, "POST frame %u B -> code=%d (after retry)", (unsigned)len, code);
    return code;
}
