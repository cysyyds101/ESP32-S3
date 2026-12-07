idf_component_register(SRCS "app_main.c"
    INCLUDE_DIRS "."
    REQUIRES driver esp_wifi esp_event esp_netif nvs_flash esp_http_client json esp_timer esp_psram)
