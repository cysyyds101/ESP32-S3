// MPU-6050 minimal driver: WHO_AM_I self-test, wake, single-shot burst read.
// Reference: InvenSense MPU-6000/6050 Register Map.
//
// Uses the ESP-IDF v6 "i2c_master" API.  The legacy driver (driver/i2c.h) is
// EOL in v6 and removed in v7, so we do not touch it.
#include "imu_mpu6050.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <string.h>

static const char *TAG = "IMU";

#define MPU_ADDR     0x68
#define MPU_ADDR_ALT 0x69
#define REG_WHO      0x75
#define REG_PWR      0x6B
#define REG_ACCEL    0x3B

// Convenience wrappers around the new bus/device handle API.
static esp_err_t reg_read(imu_mpu6050_t *dev, uint8_t reg, uint8_t *out, size_t len)
{
    return i2c_master_transmit_receive(dev->dev, &reg, 1, out, len, 500);
}

static esp_err_t reg_write(imu_mpu6050_t *dev, uint8_t reg, uint8_t val)
{
    uint8_t buf[2] = {reg, val};
    return i2c_master_transmit(dev->dev, buf, sizeof buf, 500);
}

static esp_err_t try_addr(imu_mpu6050_t *dev, uint16_t addr, uint8_t *who_out)
{
    i2c_device_config_t dev_cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = 100000,   // 100 kHz more tolerant of weak pullups
    };
    esp_err_t err = i2c_master_bus_add_device(dev->bus, &dev_cfg, &dev->dev);
    if (err != ESP_OK) return err;

    uint8_t who = 0;
    err = reg_read(dev, REG_WHO, &who, 1);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "WHO_AM_I @0x%02X failed: %s", addr, esp_err_to_name(err));
        i2c_master_bus_rm_device(dev->dev);
        dev->dev = NULL;
        return err;
    }
    *who_out = who;
    return ESP_OK;
}

esp_err_t imu_mpu6050_init(imu_mpu6050_t *dev, int port, gpio_num_t sda, gpio_num_t scl)
{
    memset(dev, 0, sizeof *dev);

    i2c_master_bus_config_t bus_cfg = {
        .i2c_port = port,
        .sda_io_num = sda,
        .scl_io_num = scl,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .intr_priority = 0,
        .trans_queue_depth = 0,
        .flags.enable_internal_pullup = true,
    };
    esp_err_t err = i2c_new_master_bus(&bus_cfg, &dev->bus);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "i2c_new_master_bus(sda=%d,scl=%d) failed: %s", sda, scl, esp_err_to_name(err));
        return err;
    }

    uint8_t who = 0;
    err = try_addr(dev, MPU_ADDR, &who);
    if (err != ESP_OK) err = try_addr(dev, MPU_ADDR_ALT, &who);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "I2C no MPU6050 on SDA=%d SCL=%d (check wiring, 3V3, AD0, pullups)",
                 sda, scl);
        i2c_del_master_bus(dev->bus);
        dev->bus = NULL;
        return err;
    }
    if (who != 0x68 && who != 0x69) {
        ESP_LOGE(TAG, "WHO_AM_I=0x%02X (expect 0x68/0x69). Check wiring/AD0.", who);
        dev->who_am_i = who;
        i2c_master_bus_rm_device(dev->dev);
        i2c_del_master_bus(dev->bus);
        dev->dev = NULL; dev->bus = NULL;
        return ESP_FAIL;
    }
    ESP_LOGI(TAG, "WHO_AM_I=0x%02X OK on SDA=%d SCL=%d", who, sda, scl);
    dev->who_am_i = who;

    uint8_t pwr = 0;
    if (reg_read(dev, REG_PWR, &pwr, 1) == ESP_OK) {
        pwr &= ~0x40;                     // clear SLEEP bit
        reg_write(dev, REG_PWR, pwr);
        vTaskDelay(pdMS_TO_TICKS(10));
    }

    dev->ready = true;
    return ESP_OK;
}

esp_err_t imu_mpu6050_read(imu_mpu6050_t *dev, imu_sample_t *s)
{
    if (!dev->ready) return ESP_ERR_INVALID_STATE;

    uint8_t b[14];
    esp_err_t err = reg_read(dev, REG_ACCEL, b, sizeof b);
    if (err != ESP_OK) return err;

    int16_t axr = (int16_t)((b[0] << 8) | b[1]);
    int16_t ayr = (int16_t)((b[2] << 8) | b[3]);
    int16_t azr = (int16_t)((b[4] << 8) | b[5]);
    int16_t tr  = (int16_t)((b[6] << 8) | b[7]);
    int16_t gxr = (int16_t)((b[8] << 8) | b[9]);
    int16_t gyr = (int16_t)((b[10] << 8) | b[11]);
    int16_t gzr = (int16_t)((b[12] << 8) | b[13]);

    // 默认量程 FS=+-2g (16384 LSB/g), FS_gyro=+-500dps
    const float A = 9.80665f / 16384.0f;
    const float G = 500.0f / 32768.0f;
    s->ax = axr * A;  s->ay = ayr * A;  s->az = azr * A;
    s->gx = gxr * G;  s->gy = gyr * G;  s->gz = gzr * G;
    s->temp_c = tr / 340.0f + 36.53f;
    return ESP_OK;
}
