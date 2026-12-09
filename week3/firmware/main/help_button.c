// help_button.c — 按键触发求助事件，POST /api/help/trigger 到 week3 服务端。
//
// 关键不变量：
//   - 本地反馈必须在任何 fetch 之前触发（即使网络完全不通佩戴者也能看到反馈）。
//   - 服务端返回 request_id + received_ms 之前，UI/串口不得渲染「远端已接收」。
//   - 同一时刻只允许一个求助在途；按键抖动 + 短按防误触；冷却期内再按不会重复上报。
//
// ESP32-S3-EYE 板载 BOOT 键为 GPIO0，按下为低电平，外接上拉或启用内部上拉。
#include "help_button.h"
#include "uploader.h"
#include "wifi_sta.h"
#include "ntp_time.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_system.h"
#include "esp_http_client.h"
#include "device_auth.local.h"
#include "driver/gpio.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

static const char *TAG = "HELP";

static help_feedback_fn s_feedback = NULL;
static char s_current_request[64];
static volatile bool s_in_flight = false;

// 冷却期：一次求助完成后，多少毫秒内再按键不会触发新求助（防抖动 + 防误按）
#define HELP_COOLDOWN_MS 1500
// 去抖：按下后必须稳定多少毫秒才算真按下
#define DEBOUNCE_MS 30
// 短按阈值：小于此值的按一下视为误触（默认关闭，留作扩展）
#define MIN_PRESS_MS 0

static int64_t s_last_done_ms = 0;

void help_button_bind_feedback(help_feedback_fn fn) { s_feedback = fn; }
bool help_button_in_flight(void) { return s_in_flight; }

static void feedback_emit(char phase, const char *rid)
{
    if (!s_feedback) return;
    int64_t ts = ntp_time_now_ms();
    if (ts <= 0) ts = esp_timer_get_time() / 1000;  // 回退到启动后毫秒
    s_feedback(phase, rid, ts);
}

esp_err_t help_button_init(void)
{
    const int gpio = CONFIG_W3_HELP_BUTTON_GPIO;
    if (gpio < 0 || gpio >= GPIO_NUM_MAX) {
        ESP_LOGE(TAG, "invalid W3_HELP_BUTTON_GPIO=%d", gpio);
        return ESP_ERR_INVALID_ARG;
    }
    gpio_config_t io = {
        .pin_bit_mask = 1ULL << gpio,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    esp_err_t err = gpio_config(&io);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "gpio_config failed: %s", esp_err_to_name(err));
        return err;
    }
    ESP_LOGI(TAG, "help button ready on GPIO%d (press=LOW)", gpio);
    return ESP_OK;
}

// 返回 base_url 与 device_id 拼好的 trigger URL，例如 http://10.1.41.11:3001/api/help/trigger
static int build_trigger_url(char *out, size_t n)
{
    const char *ing = CONFIG_W1_INGEST_URL;
    const char *suffix = strstr(ing, "/api/ingest");
    size_t base = suffix ? (size_t)(suffix - ing) : strlen(ing);
    while (base > 0 && ing[base - 1] == '/') base--;
    return snprintf(out, n, "%.*s/api/help/trigger", (int)base, ing);
}

// 取出 JSON 字段（无 cJSON：IDF v6 不再提供 json 组件，与 cmd_channel.c 同口径）。
// 只处理 trigger 响应这类扁平对象，够用且不引入依赖。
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

static int json_get_int64(const char *json, const char *key, int64_t *out)
{
    char pat[64];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return 0;
    p = strchr(p + strlen(pat), ':');
    if (!p) return 0;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if ((*p < '0' || *p > '9') && *p != '-') return 0;
    *out = (int64_t)strtoll(p, NULL, 10);
    return 1;
}

// 把服务端 JSON 响应解析为 request_id + received_ms
static bool parse_trigger_response(const char *json, char *rid_out, size_t rid_n, int64_t *received_ms_out)
{
    if (!json) return false;
    int ok = 0;
    if (!json_get_bool(json, "ok", &ok) || !ok) return false;
    if (!json_get_string(json, "request_id", rid_out, rid_n)) return false;
    if (received_ms_out) {
        *received_ms_out = 0;
        json_get_int64(json, "received_ms", received_ms_out);
    }
    return true;
}

// 同步 POST JSON 到 trigger_url，返回 body 拷贝（调用方需 free）。
// 失败返回 NULL。
static char *post_trigger(const char *url, const char *device_id, int body_len_hint_unused)
{
    char body[128];
    int n = snprintf(body, sizeof body,
                     "{\"device_id\":\"%s\",\"source\":\"button\"}", device_id);

    esp_http_client_config_t cfg = {
        .url = url,
        .timeout_ms = 4000,
        .keep_alive_enable = false,  // 求助是低频事件，不占长连接
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (c) device_http_auth(c);
    if (!c) {
        ESP_LOGW(TAG, "esp_http_client_init fail");
        return NULL;
    }
    esp_http_client_set_method(c, HTTP_METHOD_POST);
    esp_http_client_set_header(c, "Content-Type", "application/json");
    esp_http_client_set_post_field(c, body, n);

    esp_err_t err = esp_http_client_perform(c);
    int code = esp_http_client_get_status_code(c);
    char *out = NULL;
    if (err == ESP_OK && code >= 200 && code < 300) {
        int cap = 512;
        out = malloc(cap);
        if (out) {
            int got = esp_http_client_read(c, out, cap - 1);
            if (got < 0) got = 0;
            out[got] = 0;
        }
    } else {
        ESP_LOGW(TAG, "trigger POST -> err=%s code=%d", esp_err_to_name(err), code);
    }
    esp_http_client_cleanup(c);
    return out;
}

static void press_once(void)
{
    int64_t now = esp_timer_get_time() / 1000;
    if (s_in_flight) {
        ESP_LOGI(TAG, "ignore press: another help request in flight");
        return;
    }
    if (now - s_last_done_ms < HELP_COOLDOWN_MS) {
        ESP_LOGI(TAG, "ignore press: cooldown");
        return;
    }

    // 1. 本地反馈必须第一时间点亮（与网络解耦）
    s_in_flight = true;
    s_current_request[0] = 0;
    feedback_emit('l', NULL);
    ESP_LOGW(TAG, ">>> HELP pressed -- local_confirmed");

    // 2. 尝试送达远端
    char url[192];
    build_trigger_url(url, sizeof url);
    char *resp = post_trigger(url, wifi_sta_get_device_id(), 0);

    if (resp) {
        char rid[64] = {0};
        int64_t received_ms = 0;
        if (parse_trigger_response(resp, rid, sizeof rid, &received_ms)) {
            strncpy(s_current_request, rid, sizeof s_current_request - 1);
            feedback_emit('r', rid);
            ESP_LOGI(TAG, "remote_received request_id=%s received_ms=%lld",
                     rid, (long long)received_ms);
        } else {
            ESP_LOGW(TAG, "trigger 响应解析失败");
            s_in_flight = false;
            s_last_done_ms = esp_timer_get_time() / 1000;
        }
        free(resp);
    } else {
        // 网络没成功：本地反馈保留，状态清掉以便下次再按
        ESP_LOGW(TAG, "trigger POST 失败；本地反馈已点亮，但未送达远端");
        s_in_flight = false;
        s_last_done_ms = esp_timer_get_time() / 1000;
    }
}

void help_button_press_now(void) { press_once(); }

// 轮询 BOOT 键：电平变化 + 去抖。ESP32-S3-EYE 的 BOOT 按键是低电平有效。
static void help_button_task(void *arg)
{
    (void)arg;
    const int gpio = CONFIG_W3_HELP_BUTTON_GPIO;
    bool last = gpio_get_level(gpio) != 0;  // 1=未按下，0=按下
    bool stable = last;
    int64_t edge_ms = 0;
    int64_t press_start_ms = 0;

    while (1) {
        bool cur = gpio_get_level(gpio) != 0;
        int64_t now = esp_timer_get_time() / 1000;
        if (cur != last) {
            last = cur;
            edge_ms = now;
        } else if (cur != stable && now - edge_ms >= DEBOUNCE_MS) {
            stable = cur;
            if (!stable) {
                // 刚稳定到低电平 = 按下
                press_start_ms = now;
                ESP_LOGI(TAG, "button down");
            } else {
                // 刚稳定到高电平 = 松开
                int pressed_ms = (int)(now - press_start_ms);
                ESP_LOGI(TAG, "button up (held %d ms)", pressed_ms);
                if (pressed_ms >= MIN_PRESS_MS) {
                    press_once();
                }
                press_start_ms = 0;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

// 标记一次求助已经结束（viewer_responded / cancelled / expired）。
// 本仓库的 week3 服务端会异步通知，但目前固件侧只负责触发；
// 如要接收结束通知，可在后续扩展一个 poll_task。
void help_button_mark_done(char phase, const char *rid)
{
    ESP_LOGI(TAG, "help_done phase=%c rid=%s", phase, rid ? rid : "(none)");
    s_in_flight = false;
    s_current_request[0] = 0;
    s_last_done_ms = esp_timer_get_time() / 1000;
    feedback_emit(phase, rid);
}

void help_button_start(void)
{
    xTaskCreate(help_button_task, "help_btn", 4096, NULL, 5, NULL);
}
