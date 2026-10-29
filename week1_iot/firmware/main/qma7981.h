// QMA7981 —— ESP32-S3-EYE 板载三轴加速度计驱动接口。
//
// 事实依据（2026-10 核对）：
//   * 乐鑫 ESP32-S3-EYE 主板 BSP 组件表 / Zephyr 板级文档均写明板载一颗
//     QMA7981 三轴加速度计（"for screen rotation"）。esp-bsp 的
//     BSP_CAPS_IMU 标 0 只是因为官方 BSP 没给驱动，不代表硬件不存在。
//   * 引脚：SDA = GPIO4，SCL = GPIO5；与板载 OV2640 的 SCCB 复用同一对线。
//   * I2C 地址 0x12（7 位），与摄像头 0x30 共存于 I2C_NUM_0。
//   * 量程 ±8g（RANGE=0100），灵敏度 1024 LSB/g。
//     选 ±8g 而非 ±2g：手持板子做「拿起 / 倾斜」时瞬时加速度会超过 2g，
//     量程太小会削顶，曲线出现平顶，状态判定跟着失真。
#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* 板载固定连线（不可改）：与摄像头 SCCB 复用同一对线，共用 I2C_NUM_0。 */
#define QMA7981_I2C_SDA_GPIO 4
#define QMA7981_I2C_SCL_GPIO 5
#define QMA7981_I2C_ADDR     0x12

/* 一次采样的原始值与换算值。原始值保留下来，便于和串口日志、网页三处对账。 */
typedef struct {
    int16_t x_raw;      /* 14 位二进制补码原始计数 */
    int16_t y_raw;
    int16_t z_raw;
    float   ax;         /* 换算后的加速度，单位 g */
    float   ay;
    float   az;
    bool    is_new;     /* 三轴 NEWDATA 标志是否都为 1（确实是新样本） */
} qma7981_sample_t;

/*
 * 初始化 I2C_NUM_0（GPIO4/5）并唤醒传感器到 Active 模式。
 * chip_id_out 可为 NULL；非 NULL 时写回读到的芯片 ID，供上层打印自检信息。
 * 返回 ESP_OK 表示 I2C 通信成功。
 *
 * ★ 必须在 camera_eye_init() 之前调用：摄像头 SCCB 复用这条总线，
 *   先由本函数建好总线，摄像头再以「复用端口 0」的方式挂上来。
 */
esp_err_t qma7981_init(uint8_t *chip_id_out);

/* 读取一次三轴加速度。返回非 ESP_OK 表示 I2C 读失败，out 内容不可信。 */
esp_err_t qma7981_read(qma7981_sample_t *out);

/* 读指定寄存器单字节，调试自检用。 */
esp_err_t qma7981_read_reg(uint8_t reg, uint8_t *val);

/* 是否已成功初始化（供上层判断是否还能读到真实三轴）。 */
bool qma7981_ready(void);

#ifdef __cplusplus
}
#endif
