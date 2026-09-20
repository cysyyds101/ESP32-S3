#pragma once
#include "esp_err.h"
#include "esp_camera.h"
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ESP32-S3-EYE 板载 OV2640（DVP 8bit + SCCB），驱动用托管组件 espressif/esp32-camera。
//
// 引脚取自 esp-bsp 的 bsp/esp32_s3_eye/include/bsp/esp32_s3_eye.h（v6.0.0），
// 不是猜的：
//   XCLK=15  PCLK=13  VSYNC=6  HREF=7   D0..D7 = 11,9,8,10,12,18,17,16
//   SIOD(SDA)=4  SIOC(SCL)=5   （= BSP_I2C_SDA / BSP_I2C_SCL）
//   PWDN / RESET 都是 NC
// 注意 BSP_CAPS_IMU = 0：EYE 板载没有 IMU，所以加速度那一路只能靠外接 MPU6050。

esp_err_t camera_eye_init(void);
bool      camera_eye_ready(void);

// 取一帧 JPEG。返回 ESP_OK 时 *out 有效，用完必须 camera_eye_release()。
esp_err_t camera_eye_capture(camera_fb_t **out);
void      camera_eye_release(camera_fb_t *fb);

// 连续采集失败时用来兜底恢复：deinit 掉驱动再重新 init。
// 救不了"卡在 fb_get 里出不来"的情况（那得复位板子）。
esp_err_t camera_eye_recover(void);

// 上一次失败的 err 名（给网页/串口诊断用），没有失败过返回 "-"。
const char *camera_eye_last_error(void);
