// Minimal Wi-Fi STA: connect once, exponential reconnect on failure.
// device_id derived from STA MAC to keep multi-board groups distinguishable.
#include "wifi_sta.h"
#include "esp_log.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_mac.h"
#include "nvs_flash.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include <string.h>

static const char *TAG = "WIFI";
static EventGroupHandle_t s_evt;
static esp_netif_t *s_sta = NULL;
static char s_dev_id[8] = {0};

#define GOT_IP_BIT BIT0

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        ESP_LOGI(TAG, "STA start, connecting...");
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        ESP_LOGW(TAG, "disconnected, retry in 3s");
        vTaskDelay(pdMS_TO_TICKS(3000));
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = (ip_event_got_ip_t *)data;
        ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&e->ip_info.ip));
        xEventGroupSetBits(s_evt, GOT_IP_BIT);
    }
}

esp_err_t wifi_sta_init(void)
{
    s_evt = xEventGroupCreate();

    // Wi-Fi driver needs NVS; without it esp_wifi_init() aborts with
    // ESP_ERR_NVS_NOT_INITIALIZED. Erase only if the partition is corrupt.
    esp_err_t nvs = nvs_flash_init();
    if (nvs == ESP_ERR_NVS_NO_FREE_PAGES || nvs == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_LOGW(TAG, "NVS erase+reinit (%s)", esp_err_to_name(nvs));
        ESP_ERROR_CHECK(nvs_flash_erase());
        nvs = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs);

    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    s_sta = esp_netif_create_default_wifi_sta();

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));

    uint8_t mac[6];
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_STA));
    snprintf(s_dev_id, sizeof s_dev_id, "%02X%02X", mac[4], mac[5]);
    ESP_LOGI(TAG, "device_id=%s", s_dev_id);

    wifi_config_t w = {0};
    strncpy((char *)w.sta.ssid,     CONFIG_W1_WIFI_SSID,     sizeof w.sta.ssid - 1);
    strncpy((char *)w.sta.password, CONFIG_W1_WIFI_PASSWORD, sizeof w.sta.password - 1);
    w.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;

    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &w));
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &on_event, NULL));
    ESP_ERROR_CHECK(esp_wifi_start());

    // 关掉 Wi-Fi 省电。默认是 WIFI_PS_MIN_MODEM：STA 会在 DTIM beacon 之间休眠，
    // 而每发一次 HTTP 都要新建 TCP 连接（SYN -> 请求 -> 响应，约 3 个 RTT），
    // 每个 RTT 都被 beacon 周期拖慢，实测把 1 秒一次的小 POST 拖到 ~1s
    // （服务端只花 12ms，差值全在空口等待上）。
    // 开发板是 USB 供电，不需要省这点电。
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    wifi_ps_type_t ps = WIFI_PS_MIN_MODEM;
    if (esp_wifi_get_ps(&ps) == ESP_OK)
        ESP_LOGI(TAG, "wifi power save disabled, current ps=%d (0=NONE,1=MIN,2=MAX)", (int)ps);

    return ESP_OK;
}

esp_err_t wifi_sta_wait_connected(uint32_t timeout_ms)
{
    EventBits_t b = xEventGroupWaitBits(s_evt, GOT_IP_BIT, pdFALSE, pdTRUE,
                                        pdMS_TO_TICKS(timeout_ms));
    return (b & GOT_IP_BIT) ? ESP_OK : ESP_ERR_TIMEOUT;
}

esp_netif_ip_info_t wifi_sta_ip(void)
{
    esp_netif_ip_info_t ip = {0};
    if (s_sta) esp_netif_get_ip_info(s_sta, &ip);
    return ip;
}

const char *wifi_sta_get_device_id(void) { return s_dev_id; }

const char *wifi_sta_get_ssid(void)
{
    return CONFIG_W1_WIFI_SSID;
}

int wifi_sta_get_rssi(void)
{
    wifi_ap_record_t ap;
    if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK) return 0;
    return ap.rssi;
}
