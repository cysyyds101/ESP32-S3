#pragma once
#include "esp_err.h"

// ESP32-S3 on-chip temperature sensor (always present, no external wiring).
// Used as the verified real sensor source on ESP32-S3-EYE, which has no
// onboard MPU6050.
esp_err_t chip_temp_init(void);
esp_err_t chip_temp_read(float *out_c);
