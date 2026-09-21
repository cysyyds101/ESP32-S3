idf_component_register(
    SRCS "app_main.c" "cmd_channel.c"
    INCLUDE_DIRS "."
    REQUIRES
        esp_http_client
        esp_timer
        esp_wifi
        esp_netif
        nvs_flash
        json
        esp_driver_gpio
)
