// QMA7981 —— ESP32-S3-EYE 板载三轴加速度计驱动实现。
//
// 寄存器与数值依据 QST 原厂《QMA7981 Datasheet Rev. A》：
//   * 0x00 CHIP_ID（只读，默认值由芯片 NVM 决定，EYE 上实测 0xE7）
//   * 0x01~0x06 X/Y/Z 三轴数据（每轴 LSB + MSB 两字节）
//   * 0x0F FSR 量程、0x10 BW 带宽、0x11 PM 电源模式
//   * 上电默认 standby，必须置 PM<7>=1 才进 Active。
//
// 使用 ESP-IDF v6 的 "i2c_master" 新 API（driver/i2c_master.h）。
// 旧的 driver/i2c.h 在 v6 已标 EOL、v7 移除，所以这里不碰。
#include "qma7981.h"

#include "driver/i2c_master.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

static const char *TAG = "QMA7981";

/* ---- 硬件参数 ---- */
/* SDA/SCL/地址见 qma7981.h（板载固定连线，对外也可见）。 */
#define QMA7981_I2C_FREQ_HZ     400000

/* ---- 寄存器 ---- */
#define QMA7981_REG_CHIP_ID     0x00
#define QMA7981_REG_X_LSB       0x01   /* 0x01~0x06 三轴连续 6 字节 */
#define QMA7981_REG_FSR         0x0F
#define QMA7981_REG_BW          0x10
#define QMA7981_REG_PM          0x11

/* ---- 数值 ---- */
#define QMA7981_CHIP_ID_EXPECT  0xE7   /* EYE 实测值；仅告警，不作失败判据 */
#define QMA7981_RANGE_8G_BITS   0x04   /* RANGE<3:0>=0100 -> ±8g */
#define QMA7981_LSB_PER_G       1024.0f

#define I2C_TIMEOUT_MS          100

static i2c_master_bus_handle_t s_bus;
static i2c_master_dev_handle_t s_dev;
static bool s_inited = false;

// I2C 事务互斥锁。
// 一次 `i2c_master_transmit_receive` 是「写寄存器地址 + 读 N 字节」两段时序，
// 中间若被别的任务（比如摄像头 SCCB）插进来，读到的一定是半新半旧的数据——
// 而且不会报错，只在曲线上冒个尖刺，极易被当成「传感器噪声」放过去。
static SemaphoreHandle_t s_i2c_mtx;

bool qma7981_ready(void)
{
    return s_inited;
}

/* ---- 底层读写 ---- */

esp_err_t qma7981_read_reg(uint8_t reg, uint8_t *val)
{
    if (!s_inited || val == NULL) return ESP_ERR_INVALID_STATE;
    if (s_i2c_mtx) xSemaphoreTake(s_i2c_mtx, portMAX_DELAY);
    esp_err_t ret = i2c_master_transmit_receive(s_dev, &reg, 1, val, 1,
                                                pdMS_TO_TICKS(I2C_TIMEOUT_MS));
    if (s_i2c_mtx) xSemaphoreGive(s_i2c_mtx);
    return ret;
}

static esp_err_t write_reg(uint8_t reg, uint8_t val)
{
    if (!s_inited) return ESP_ERR_INVALID_STATE;
    uint8_t buf[2] = {reg, val};
    if (s_i2c_mtx) xSemaphoreTake(s_i2c_mtx, portMAX_DELAY);
    esp_err_t ret = i2c_master_transmit(s_dev, buf, sizeof buf,
                                        pdMS_TO_TICKS(I2C_TIMEOUT_MS));
    if (s_i2c_mtx) xSemaphoreGive(s_i2c_mtx);
    return ret;
}

/*
 * 14 位二进制补码合成。
 * 手册：加速度为 14 位补码，MSB 在高字节，LSB 低字节的 bit7~bit2，
 *       bit0 是 NEWDATA 标志。故 (MSB<<8 | LSB&0xFC) >> 2。
 * ★ 必须做符号扩展：0~8191 为正，8192~16383 为负。
 *   不做的话，板子平放时 x 原始量 15792 会被读成 +15.4g（早已超 ±8g 量程，
 *   物理上不可能），正确解读应为 15792-16384 = -592，即 -0.578g。
 */
static inline int16_t compose(uint8_t lsb, uint8_t msb)
{
    uint16_t u = (uint16_t)(((uint16_t)msb << 8) | ((uint16_t)lsb & 0xFC)) >> 2;
    if (u & 0x2000) return (int16_t)(u | 0xC000);
    return (int16_t)u;
}

/* ---- 初始化 ---- */

esp_err_t qma7981_init(uint8_t *chip_id_out)
{
    esp_err_t ret;

    if (s_inited) {
        if (chip_id_out) qma7981_read_reg(QMA7981_REG_CHIP_ID, chip_id_out);
        return ESP_OK;
    }

    // 0) 先把锁建好——下面第 3 步就要读寄存器了。
    if (s_i2c_mtx == NULL) {
        s_i2c_mtx = xSemaphoreCreateMutex();
        if (s_i2c_mtx == NULL) return ESP_ERR_NO_MEM;
    }

    // 1) 建 I2C_NUM_0 总线。S3-EYE 的 SDA/SCL 无外部上拉，必须开内部上拉。
    i2c_master_bus_config_t bus_cfg = {
        .i2c_port = I2C_NUM_0,
        .sda_io_num = QMA7981_I2C_SDA_GPIO,
        .scl_io_num = QMA7981_I2C_SCL_GPIO,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    ret = i2c_new_master_bus(&bus_cfg, &s_bus);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "建 I2C 总线失败(SDA=%d SCL=%d): %s",
                 QMA7981_I2C_SDA_GPIO, QMA7981_I2C_SCL_GPIO, esp_err_to_name(ret));
        return ret;
    }

    // 2) 挂载从机
    i2c_device_config_t dev_cfg = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = QMA7981_I2C_ADDR,
        .scl_speed_hz = QMA7981_I2C_FREQ_HZ,
    };
    ret = i2c_master_bus_add_device(s_bus, &dev_cfg, &s_dev);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "挂载从机 0x%02X 失败: %s", QMA7981_I2C_ADDR, esp_err_to_name(ret));
        return ret;
    }
    s_inited = true;

    // 3) 读芯片 ID 自检。0x00 默认值由 NVM 决定，批次可能不同，故只告警不失败。
    uint8_t chip_id = 0;
    ret = qma7981_read_reg(QMA7981_REG_CHIP_ID, &chip_id);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "读芯片 ID 失败: %s。检查 SDA=GPIO%d / SCL=GPIO%d / 地址 0x%02X",
                 esp_err_to_name(ret), QMA7981_I2C_SDA_GPIO, QMA7981_I2C_SCL_GPIO,
                 QMA7981_I2C_ADDR);
        s_inited = false;
        return ret;
    }
    if (chip_id_out) *chip_id_out = chip_id;
    if (chip_id != QMA7981_CHIP_ID_EXPECT) {
        ESP_LOGW(TAG, "芯片 ID=0x%02X（预期 0x%02X）。该寄存器由 NVM 决定，"
                      "批次不同可能不一致；I2C 通信正常，继续。", chip_id, QMA7981_CHIP_ID_EXPECT);
    } else {
        ESP_LOGI(TAG, "芯片 ID=0x%02X，自检通过", chip_id);
    }

    // 4) 显式设量程 ±8g，不依赖复位默认值。
    ret = write_reg(QMA7981_REG_FSR, QMA7981_RANGE_8G_BITS);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "设量程失败: %s", esp_err_to_name(ret));
        return ret;
    }

    // 5) 进 Active 模式（PM<7>=1），保留其它位复位默认值。
    uint8_t pm = 0;
    ret = qma7981_read_reg(QMA7981_REG_PM, &pm);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "读 PM 寄存器失败: %s", esp_err_to_name(ret));
        return ret;
    }
    pm |= 0x80;
    ret = write_reg(QMA7981_REG_PM, pm);
    if (ret != ESP_OK) {
        ESP_LOGE(TAG, "写 PM 寄存器失败: %s", esp_err_to_name(ret));
        return ret;
    }

    // 6) Active 后唤醒约 1ms。
    vTaskDelay(pdMS_TO_TICKS(20));

    ESP_LOGI(TAG, "初始化完成：±8g / %.0f LSB/g / Active（SDA=%d SCL=%d 地址 0x%02X）",
             QMA7981_LSB_PER_G, QMA7981_I2C_SDA_GPIO, QMA7981_I2C_SCL_GPIO, QMA7981_I2C_ADDR);
    return ESP_OK;
}

/* ---- 读一次三轴 ---- */

esp_err_t qma7981_read(qma7981_sample_t *out)
{
    if (!s_inited) return ESP_ERR_INVALID_STATE;
    if (out == NULL) return ESP_ERR_INVALID_ARG;

    // 一次连读 0x01~0x06 共 6 字节，减少 I2C 事务。
    uint8_t raw[6] = {0};
    uint8_t reg = QMA7981_REG_X_LSB;
    if (s_i2c_mtx) xSemaphoreTake(s_i2c_mtx, portMAX_DELAY);
    esp_err_t ret = i2c_master_transmit_receive(s_dev, &reg, 1, raw, sizeof raw,
                                                pdMS_TO_TICKS(I2C_TIMEOUT_MS));
    if (s_i2c_mtx) xSemaphoreGive(s_i2c_mtx);
    if (ret != ESP_OK) return ret;

    // NEWDATA 在各轴 LSB 的 bit0；三轴都新才算真新样本。
    out->is_new = (raw[0] & 0x01) && (raw[2] & 0x01) && (raw[4] & 0x01);

    out->x_raw = compose(raw[0], raw[1]);
    out->y_raw = compose(raw[2], raw[3]);
    out->z_raw = compose(raw[4], raw[5]);

    out->ax = (float)out->x_raw / QMA7981_LSB_PER_G;
    out->ay = (float)out->y_raw / QMA7981_LSB_PER_G;
    out->az = (float)out->z_raw / QMA7981_LSB_PER_G;
    return ESP_OK;
}
