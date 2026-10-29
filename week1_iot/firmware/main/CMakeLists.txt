idf_component_register(
    SRCS "app_main.c"
         "qma7981.c"
         "chip_temp.c"
         "camera_eye.c"
         "wifi_sta.c"
         "ntp_time.c"
         "uploader.c"
         "cmd_channel.c"
    INCLUDE_DIRS "."
    # ESP-IDF v6 splits the old monolithic "driver" component into per-peripheral
    # components, so REQUIRES driver alone no longer exposes driver/gpio.h or
    # driver/i2c.h -- they now come from esp_driver_gpio / esp_driver_i2c.
    # v6 also removed the standalone `esp_sntp` component; SNTP lives in esp_netif
    # (<esp_netif_sntp.h>).  Requiring "esp_sntp" breaks the build.
    REQUIRES driver
             esp_driver_gpio
             esp_driver_i2c
             esp_driver_tsens
             esp_wifi
             esp_event
             esp_netif
             esp_http_client
             # uploader.c 用 esp_timer_get_time() 给 POST 计时。
             # 它不在 main 的默认公共依赖里，必须显式声明。
             esp_timer
             nvs_flash
             # 摄像头：托管组件 espressif/esp32-camera（见 main/idf_component.yml）。
             # 它自己会 REQUIRES esp_driver_ledc / esp_driver_spi 等，这里显式列一下
             # 方便读代码时知道依赖了什么。
             esp_driver_ledc
             esp_driver_spi
)
