idf_component_register(
    SRCS "app_main.c"
         "imu_mpu6050.c"
         "chip_temp.c"
         "camera_eye.c"
         "wifi_sta.c"
         "ntp_time.c"
         "uploader.c"
         "cmd_channel.c"
         "help_button.c"
    INCLUDE_DIRS "."
    # ESP-IDF v6 拆分 driver 为 esp_driver_gpio / esp_driver_i2c 等。
    REQUIRES driver
             esp_driver_gpio
             esp_driver_i2c
             esp_driver_tsens
             esp_wifi
             esp_event
             esp_netif
             esp_http_client
             esp_timer
             nvs_flash
             esp_driver_ledc
             esp_driver_spi
)
