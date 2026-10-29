#include "chip_temp.h"
#include "driver/temperature_sensor.h"
#include "esp_log.h"

static const char *TAG = "TSENS";
static temperature_sensor_handle_t s_tsens = NULL;

esp_err_t chip_temp_init(void)
{
    if (s_tsens) return ESP_OK;
    // Wide range so install succeeds across lab temperatures on ESP32-S3.
    temperature_sensor_config_t cfg = TEMPERATURE_SENSOR_CONFIG_DEFAULT(-10, 80);
    esp_err_t err = temperature_sensor_install(&cfg, &s_tsens);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "install failed: %s", esp_err_to_name(err));
        return err;
    }
    err = temperature_sensor_enable(s_tsens);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "enable failed: %s", esp_err_to_name(err));
        return err;
    }
    ESP_LOGI(TAG, "on-chip temperature sensor ready");
    return ESP_OK;
}

esp_err_t chip_temp_read(float *out_c)
{
    if (!s_tsens || !out_c) return ESP_ERR_INVALID_STATE;
    return temperature_sensor_get_celsius(s_tsens, out_c);
}
