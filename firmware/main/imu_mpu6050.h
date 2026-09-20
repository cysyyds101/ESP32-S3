#pragma once
#include "esp_err.h"
#include "driver/i2c_master.h"
#include "driver/gpio.h"

// ESP-IDF v6 marks the legacy driver (driver/i2c.h) as END-OF-LIFE and removes it
// in v7, so this driver uses the new "i2c_master" API (driver/i2c_master.h).
typedef struct {
    i2c_master_bus_handle_t bus;
    i2c_master_dev_handle_t dev;
    bool                    ready;
    uint8_t                 who_am_i;   // 0x68 when MPU6050 responds
} imu_mpu6050_t;

typedef struct {
    float ax, ay, az;   // m/s^2
    float gx, gy, gz;   // dps
    float temp_c;
} imu_sample_t;

esp_err_t imu_mpu6050_init(imu_mpu6050_t *dev, int port, gpio_num_t sda, gpio_num_t scl);
esp_err_t imu_mpu6050_read(imu_mpu6050_t *dev, imu_sample_t *s);
