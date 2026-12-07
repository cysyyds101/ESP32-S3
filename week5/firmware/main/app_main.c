/* Week5: standalone ESP32-S3-EYE microphone client, ESP-IDF >= 5.2.
 * Pin source: https://raw.githubusercontent.com/espressif/esp-bsp/master/bsp/esp32_s3_eye/include/bsp/esp32_s3_eye.h
 * Does NOT include week3 sensor/camera/help firmware or board-side playback.
 */
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sdkconfig.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/event_groups.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_idf_version.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_psram.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs_flash.h"
#include "cJSON.h"

#if ESP_IDF_VERSION < ESP_IDF_VERSION_VAL(5, 2, 0)
#error "This project requires ESP-IDF 5.2 or newer"
#endif
#define SAMPLE_RATE 16000
#define MAX_SECONDS 10
#define WAV_HEADER 44
#define MAX_PCM_BYTES (SAMPLE_RATE * MAX_SECONDS * 2)
#define RESPONSE_CAP 4096
#define WIFI_CONNECTED BIT0
#define BOOT_PIN GPIO_NUM_0
#define MIC_BCLK GPIO_NUM_41
#define MIC_WS GPIO_NUM_42
#define MIC_DIN GPIO_NUM_2
static const char *TAG = "W5_VOICE";
static EventGroupHandle_t wifi_events;
static i2s_chan_handle_t rx;
static uint8_t *wav;
static char response[RESPONSE_CAP];

/* Called only from app_main: 30 ms stable falling edge, never auto-repeat. */
static bool button_pressed(void)
{
    static int last_raw = 1, stable = 1;
    static int64_t changed_at;
    int raw = gpio_get_level(BOOT_PIN);
    int64_t now = esp_timer_get_time();
    if (raw != last_raw) { last_raw = raw; changed_at = now; }
    if (raw != stable && now - changed_at >= 30000) {
        stable = raw;
        return stable == 0;
    }
    return false;
}

/* Ignore all clicks during HTTP; require release before the next recording. */
static void wait_button_release(void)
{
    int64_t released_at = 0;
    while (true) {
        (void)button_pressed();
        if (gpio_get_level(BOOT_PIN)) {
            if (!released_at) released_at = esp_timer_get_time();
            if (esp_timer_get_time() - released_at >= 60000) return;
        } else released_at = 0;
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

static void wifi_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        xEventGroupClearBits(wifi_events, WIFI_CONNECTED);
        ESP_LOGW(TAG, "[wifi_disconnected] Will reconnect every 2 seconds; check AP/password.");
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        xEventGroupSetBits(wifi_events, WIFI_CONNECTED);
        ESP_LOGI(TAG, "[wifi_connected] IP=" IPSTR, IP2STR(&e->ip_info.ip));
    }
}

static void wifi_reconnector(void *arg)
{
    (void)arg;
    while (true) {
        if (!(xEventGroupGetBits(wifi_events) & WIFI_CONNECTED)) {
            esp_err_t err = esp_wifi_connect();
            if (err != ESP_OK && err != ESP_ERR_WIFI_CONN) {
                ESP_LOGW(TAG, "Wi-Fi connect: %s", esp_err_to_name(err));
            }
        }
        vTaskDelay(pdMS_TO_TICKS(2000));
    }
}

static bool wait_wifi(void)
{
    ESP_LOGI(TAG, "[waiting_wifi] Waiting up to 30 seconds for an IP address...");
    bool ok = (xEventGroupWaitBits(wifi_events, WIFI_CONNECTED, pdFALSE, pdTRUE,
                                  pdMS_TO_TICKS(30000)) & WIFI_CONNECTED) != 0;
    if (!ok) ESP_LOGE(TAG, "[network_timeout] No IP; recording not uploaded. Use browser text/microphone or retry later.");
    return ok;
}

static void wifi_init(void)
{
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    wifi_events = xEventGroupCreate();
    if (!wifi_events || !esp_netif_create_default_wifi_sta()) {
        ESP_LOGE(TAG, "[fatal] Wi-Fi allocation failed"); abort();
    }
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event, NULL));
    wifi_config_t cfg = {0};
    snprintf((char *)cfg.sta.ssid, sizeof(cfg.sta.ssid), "%s", CONFIG_W5_WIFI_SSID);
    snprintf((char *)cfg.sta.password, sizeof(cfg.sta.password), "%s", CONFIG_W5_WIFI_PASSWORD);
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &cfg));
    ESP_ERROR_CHECK(esp_wifi_start());
    if (xTaskCreate(wifi_reconnector, "wifi_retry", 3072, NULL, 4, NULL) != pdPASS) {
        ESP_LOGE(TAG, "[fatal] Cannot create Wi-Fi reconnect task"); abort();
    }
}

static esp_err_t mic_init(void)
{
    i2s_chan_config_t chan = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    esp_err_t err = i2s_new_channel(&chan, NULL, &rx);
    if (err != ESP_OK) return err;
    i2s_std_config_t cfg = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(SAMPLE_RATE),
        /* Read both 32-bit slots explicitly, then select one and keep high 16 bits. */
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = {
            .mclk = I2S_GPIO_UNUSED, .bclk = MIC_BCLK, .ws = MIC_WS,
            .dout = I2S_GPIO_UNUSED, .din = MIC_DIN,
            .invert_flags = { .mclk_inv = false, .bclk_inv = false, .ws_inv = false },
        },
    };
    return i2s_channel_init_std_mode(rx, &cfg);
}

static void le16(uint8_t *p, uint16_t v) { p[0] = v; p[1] = v >> 8; }
static void le32(uint8_t *p, uint32_t v) { le16(p, v); le16(p + 2, v >> 16); }
static void wav_header(size_t pcm_bytes)
{
    memcpy(wav, "RIFF", 4); le32(wav + 4, pcm_bytes + 36);
    memcpy(wav + 8, "WAVEfmt ", 8); le32(wav + 16, 16);
    le16(wav + 20, 1); le16(wav + 22, 1); le32(wav + 24, SAMPLE_RATE);
    le32(wav + 28, SAMPLE_RATE * 2); le16(wav + 32, 2); le16(wav + 34, 16);
    memcpy(wav + 36, "data", 4); le32(wav + 40, pcm_bytes);
}

static size_t record_audio(void)
{
    int32_t raw[256]; /* 128 stereo frames / read, internal stack, no PSRAM DMA requirement */
    size_t used = 0;
    int peak = 0;
    esp_err_t err = i2s_channel_enable(rx);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "[record_failed] Enable I2S: %s", esp_err_to_name(err)); return 0;
    }
    int64_t start = esp_timer_get_time();
    bool failed = false;
    ESP_LOGI(TAG, "[recording] Speak now; click BOOT to stop. Maximum 10 seconds.");
    while (used < MAX_PCM_BYTES && esp_timer_get_time() - start < MAX_SECONDS * 1000000LL) {
        if (button_pressed()) { ESP_LOGI(TAG, "[record_stop] BOOT pressed"); break; }
        size_t bytes = 0;
        err = i2s_channel_read(rx, raw, sizeof(raw), &bytes, 20);
        if (err != ESP_OK && err != ESP_ERR_TIMEOUT) {
            ESP_LOGE(TAG, "[record_failed] I2S read: %s", esp_err_to_name(err)); failed = true; break;
        }
        /* Discard first 60 ms for microphone/clock startup settling. */
        if (esp_timer_get_time() - start < 60000) continue;
        for (size_t frame = 0; frame < bytes / (2 * sizeof(int32_t)) && used < MAX_PCM_BYTES; ++frame) {
#ifdef CONFIG_W5_MIC_RIGHT_SLOT
            int16_t sample = (int16_t)(raw[frame * 2 + 1] >> 16);
#else
            int16_t sample = (int16_t)(raw[frame * 2] >> 16);
#endif
            le16(wav + WAV_HEADER + used, (uint16_t)sample);
            used += 2;
            int mag = sample < 0 ? -(int)sample : (int)sample;
            if (mag > peak) peak = mag;
        }
    }
    err = i2s_channel_disable(rx);
    if (err != ESP_OK) ESP_LOGW(TAG, "I2S disable: %s", esp_err_to_name(err));
    ESP_LOGI(TAG, "[recorded] %u bytes, %u ms, peak=%d/32768", (unsigned)used,
             (unsigned)(used * 1000 / (SAMPLE_RATE * 2)), peak);
    if (failed) return 0;
    if (used < SAMPLE_RATE * 2 / 5) { /* 200 ms mono PCM */
        ESP_LOGE(TAG, "[too_short] Less than 200 ms. Click start, speak, then click stop."); return 0;
    }
    if (peak < 8) {
        ESP_LOGE(TAG, "[no_signal] Near-zero PCM. Check microphone slot/pins; no upload. Text input remains usable."); return 0;
    }
    /* Quiet room/background noise is not a speech detector: server ASR must reject no speech. */
    if (peak == 32768 || peak == 32767) ESP_LOGW(TAG, "[clipping] Move farther from microphone.");
    wav_header(used);
    return used + WAV_HEADER;
}

/* Bounded, synchronous HTTP exchange. Never retry a POST automatically (could duplicate a task).
 * GET body can contain arbitrary user text: print via a fixed format, not as a format string.
 */
static bool http_exchange(const char *url, const uint8_t *body, size_t len, int *status)
{
    response[0] = '\0';
    esp_http_client_config_t cfg = {
        .url = url, .timeout_ms = CONFIG_W5_HTTP_TIMEOUT_MS,
        .buffer_size = 1024, .disable_auto_redirect = true,
    };
    esp_http_client_handle_t client = esp_http_client_init(&cfg);
    if (!client) { ESP_LOGE(TAG, "[http_failed] Client allocation failed"); return false; }
    esp_http_client_set_method(client, body ? HTTP_METHOD_POST : HTTP_METHOD_GET);
    if (body) esp_http_client_set_header(client, "Content-Type", "audio/wav");
    esp_http_client_set_header(client, "Accept", "application/json");
    esp_err_t err = esp_http_client_open(client, (int)len);
    bool ok = false;
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "[http_failed] Connect/open: %s; check LAN IP, port 3003, firewall", esp_err_to_name(err));
        goto cleanup;
    }
    for (size_t sent = 0; sent < len;) {
        size_t chunk = len - sent;
        if (chunk > 4096) chunk = 4096;
        int n = esp_http_client_write(client, (const char *)body + sent, (int)chunk);
        if (n <= 0) { ESP_LOGE(TAG, "[upload_failed] Send interrupted; check browser before retrying"); goto cleanup; }
        sent += n;
    }
    if (esp_http_client_fetch_headers(client) < 0) {
        ESP_LOGE(TAG, "[http_failed] Response header timeout/error; POST may already be accepted; check browser"); goto cleanup;
    }
    *status = esp_http_client_get_status_code(client);
    size_t total = 0;
    while (total < sizeof(response) - 1) {
        int n = esp_http_client_read(client, response + total, sizeof(response) - 1 - total);
        if (n < 0) { ESP_LOGE(TAG, "[http_failed] Response read failed"); goto cleanup; }
        if (n == 0) {
            if (!esp_http_client_is_complete_data_received(client)) {
                ESP_LOGE(TAG, "[http_failed] Incomplete response/timeout"); goto cleanup;
            }
            break;
        }
        total += n;
    }
    response[total] = '\0';
    if (total == sizeof(response) - 1 && !esp_http_client_is_complete_data_received(client)) {
        ESP_LOGE(TAG, "[http_failed] JSON exceeds %u bytes; inspect browser", (unsigned)sizeof(response) - 1); goto cleanup;
    }
    ok = true;
cleanup:
    esp_http_client_close(client);
    esp_http_client_cleanup(client);
    return ok;
}

static bool safe_id(const char *id)
{
    if (!id || !*id || strlen(id) > 128) return false;
    for (const char *p = id; *p; ++p) {
        if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
              (*p >= '0' && *p <= '9') || *p == '_' || *p == '-')) return false;
    }
    return true;
}

static void upload_and_poll(size_t len)
{
    if (!wait_wifi()) return;
    char url[384], id[129];
    int n = snprintf(url, sizeof(url), "%s/api/voice?source=esp32-s3-eye", CONFIG_W5_SERVER_BASE_URL);
    if (n < 0 || (size_t)n >= sizeof(url)) { ESP_LOGE(TAG, "Server URL too long"); return; }
    int status = 0;
    ESP_LOGI(TAG, "[uploading] %u bytes -> %s", (unsigned)len, url);
    if (!http_exchange(url, wav, len, &status)) return;
    if (status != 202) {
        ESP_LOGE(TAG, "[upload_rejected] HTTP %d: %s", status, response); return;
    }
    cJSON *json = cJSON_Parse(response);
    const cJSON *j_id = cJSON_GetObjectItemCaseSensitive(json, "id");
    if (!cJSON_IsString(j_id) || !safe_id(j_id->valuestring)) {
        ESP_LOGE(TAG, "[protocol_error] 202 without a valid id: %s", response); cJSON_Delete(json); return;
    }
    snprintf(id, sizeof(id), "%s", j_id->valuestring);
    cJSON_Delete(json);
    ESP_LOGI(TAG, "[accepted] id=%s; 202 means queued, NOT recognized/executed/playback complete.", id);
    n = snprintf(url, sizeof(url), "%s/api/jobs/%s", CONFIG_W5_SERVER_BASE_URL, id);
    if (n < 0 || (size_t)n >= sizeof(url)) {
        ESP_LOGE(TAG, "[poll_failed] Job URL too long; inspect accepted id=%s in browser", id); return;
    }
    int64_t deadline = esp_timer_get_time() + CONFIG_W5_JOB_WAIT_SECONDS * 1000000LL;
    while (esp_timer_get_time() < deadline) {
        vTaskDelay(pdMS_TO_TICKS(1500));
        if (!wait_wifi() || !http_exchange(url, NULL, 0, &status)) return;
        if (status != 200) { ESP_LOGE(TAG, "[poll_failed] HTTP %d: %s", status, response); return; }
        json = cJSON_Parse(response);
        const cJSON *state = cJSON_GetObjectItemCaseSensitive(json, "state");
        if (!cJSON_IsString(state)) {
            ESP_LOGE(TAG, "[protocol_error] Missing job state: %s", response); cJSON_Delete(json); return;
        }
        ESP_LOGI(TAG, "[job] id=%s state=%s JSON=%s", id, state->valuestring, response);
        bool confirmation = strcmp(state->valuestring, "awaiting_confirmation") == 0;
        bool terminal = strcmp(state->valuestring, "ready") == 0 ||
                        strcmp(state->valuestring, "text_only") == 0 || strcmp(state->valuestring, "failed") == 0;
        cJSON_Delete(json);
        if (confirmation) {
            ESP_LOGI(TAG, "[confirmation_required] Open computer browser list; review recognized text and confirm there. Firmware NEVER auto-confirms.");
            return;
        }
        if (terminal) {
            ESP_LOGI(TAG, "[browser_output] Inspect result/error in browser; click play there. Board has NO speaker."); return;
        }
    }
    ESP_LOGW(TAG, "[job_timeout] Poll deadline reached; job NOT cancelled. Inspect id=%s in browser before retrying.", id);
}

void app_main(void)
{
    ESP_LOGI(TAG, "Standalone voice client: replaces week3 firmware; no sensor/camera acquisition here.");
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase()); err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);
    gpio_config_t button = {
        .pin_bit_mask = 1ULL << BOOT_PIN, .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE, .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&button));
    if (!esp_psram_is_initialized()) {
        ESP_LOGE(TAG, "[fatal] PSRAM not available. Enable octal PSRAM for ESP32-S3-EYE; no recording."); return;
    }
    wav = heap_caps_malloc(MAX_PCM_BYTES + WAV_HEADER, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!wav) { ESP_LOGE(TAG, "[fatal] Cannot allocate 320044-byte PSRAM WAV buffer"); return; }
    err = mic_init();
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "[fatal] I2S init: %s", esp_err_to_name(err)); free(wav); return;
    }
    wifi_init();
    (void)wait_wifi();
    while (true) {
        wait_button_release();
        ESP_LOGI(TAG, "[idle] Click BOOT after startup to record, click again to stop. Browser text input remains available.");
        while (!button_pressed()) vTaskDelay(pdMS_TO_TICKS(10));
        size_t len = record_audio();
        if (len) upload_and_poll(len);
        ESP_LOGI(TAG, "[cycle_finished] Busy-time clicks ignored; release BOOT before next recording.");
    }
}
