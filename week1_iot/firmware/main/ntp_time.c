// Initialize SNTP to pool.ntp.org. Once synced, the log prints "TIME_READY".
// We never block forever: ntp_time_now_ms() returns -1 until synced.
//
// NOTE: ESP-IDF v6 removed the standalone `esp_sntp` component; SNTP now lives
// inside `esp_netif` and is exposed through <esp_netif_sntp.h>.
#include "ntp_time.h"
#include "esp_log.h"
#include "esp_netif_sntp.h"
#include "esp_netif.h"
#include "lwip/ip_addr.h"
#include "freertos/FreeRTOS.h"
#include <sys/time.h>
#include <time.h>

static const char *TAG = "NTP";
static volatile int s_synced = 0;

static void sync_cb(struct timeval *tv)
{
    (void)tv;
    s_synced = 1;
    ESP_LOGI(TAG, "TIME_READY now=%lld", (long long)(ntp_time_now_ms()));
}

void ntp_time_init(void)
{
    // A second, China-reachable server as fallback: some campus networks block
    // or rate-limit pool.ntp.org.
    esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(
        2, ESP_SNTP_SERVER_LIST("pool.ntp.org", "ntp.aliyun.com"));

    cfg.sync_cb = sync_cb;
    cfg.smooth_sync = false;
    cfg.server_from_dhcp = true;   // prefer the NTP server offered by DHCP if any
    cfg.renew_servers_after_new_IP = true;
    cfg.ip_event_to_renew = IP_EVENT_STA_GOT_IP;
    cfg.index_of_first_server = 2; // DHCP servers are appended after ours
    cfg.wait_for_sync = false;     // never block init; we poll ntp_time_now_ms()
    cfg.start = true;

    esp_err_t err = esp_netif_sntp_init(&cfg);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_netif_sntp_init failed: %s", esp_err_to_name(err));
    } else {
        ESP_LOGI(TAG, "SNTP started (pool.ntp.org, ntp.aliyun.com)");
    }
}

int ntp_time_synced(void)
{
    return s_synced;
}

int64_t ntp_time_now_ms(void)
{
    struct timeval tv;
    if (!s_synced) return -1;               // no trustable time yet
    if (gettimeofday(&tv, NULL) != 0) return -1;
    if (tv.tv_sec < 1700000000L) return -1; // guard against 1970 default (2023-11-14)
    return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}
