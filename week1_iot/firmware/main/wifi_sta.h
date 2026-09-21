#pragma once
#include "esp_err.h"
#include "esp_netif.h"
#include <stdint.h>

esp_err_t wifi_sta_init(void);
esp_err_t wifi_sta_wait_connected(uint32_t timeout_ms);
esp_netif_ip_info_t wifi_sta_ip(void);
const char *wifi_sta_get_device_id(void);   // STA MAC 后 4 位，例 "709C"
const char *wifi_sta_get_ssid(void);
int wifi_sta_get_rssi(void);                // dBm, 0 if unknown
