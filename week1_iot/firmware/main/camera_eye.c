// ESP32-S3-EYE OV2640 采集，基于托管组件 espressif/esp32-camera。
#include "camera_eye.h"
#include "esp_log.h"
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
// I2C_NUM_0：让摄像头 SCCB 复用 qma7981 建好的那条 I2C 总线。
// （I2C_NUM_0 由 driver/i2c_master.h 间接引入；driver/i2c_types.h 里没有。）
#include "driver/i2c_master.h"

static const char *TAG = "CAM";

// ---- ESP32-S3-EYE 摄像头引脚（见 esp-bsp esp32_s3_eye.h）----
#define CAM_PIN_PWDN    (-1)   // 板上未接
#define CAM_PIN_RESET   (-1)   // 板上未接
#define CAM_PIN_XCLK    (15)
#define CAM_PIN_SIOD    (4)    // SCCB SDA
#define CAM_PIN_SIOC    (5)    // SCCB SCL
#define CAM_PIN_D7      (16)
#define CAM_PIN_D6      (17)
#define CAM_PIN_D5      (18)
#define CAM_PIN_D4      (12)
#define CAM_PIN_D3      (10)
#define CAM_PIN_D2      (8)
#define CAM_PIN_D1      (9)
#define CAM_PIN_D0      (11)
#define CAM_PIN_VSYNC   (6)
#define CAM_PIN_HREF    (7)
#define CAM_PIN_PCLK    (13)

// esp-bsp 里 BSP_CAMERA_XCLK_CLOCK_MHZ = 16
#define CAM_XCLK_HZ     (16 * 1000 * 1000)

#if CONFIG_W1_CAM_SIZE_VGA
#  define CAM_FRAMESIZE FRAMESIZE_VGA     // 640x480
#elif CONFIG_W1_CAM_SIZE_QQVGA
#  define CAM_FRAMESIZE FRAMESIZE_QQVGA   // 160x120
#else
#  define CAM_FRAMESIZE FRAMESIZE_QVGA    // 320x240
#endif

static bool s_ready = false;
static char s_last_err[48] = "-";

static void note_err(const char *what, esp_err_t err)
{
    snprintf(s_last_err, sizeof s_last_err, "%s:%s", what, esp_err_to_name(err));
}

const char *camera_eye_last_error(void) { return s_last_err; }
bool camera_eye_ready(void) { return s_ready; }

esp_err_t camera_eye_init(void)
{
    camera_config_t cfg = {
        .pin_pwdn       = CAM_PIN_PWDN,
        .pin_reset      = CAM_PIN_RESET,
        .pin_xclk       = CAM_PIN_XCLK,
        // ★ SCCB 与板载 QMA7981 加速度计共用 GPIO4/5。这里**必须写 -1**，
        //   否则 esp_camera_init 会走 SCCB_Init 自己新建一条 I2C 总线，
        //   两个 I2C 控制器抢同一对物理线 → 加速度计读数失败。
        //   写 -1 并指定 sccb_i2c_port=I2C_NUM_0，摄像头就复用 qma7981_init()
        //   已经建好的那条共享总线（0x12 加速度计与 0x30 摄像头共存，分时复用）。
        //   前提：qma7981_init() 必须在 camera_eye_init() 之前调用。
        .pin_sccb_sda   = -1,
        .pin_sccb_scl   = -1,
        .pin_d7         = CAM_PIN_D7,
        .pin_d6         = CAM_PIN_D6,
        .pin_d5         = CAM_PIN_D5,
        .pin_d4         = CAM_PIN_D4,
        .pin_d3         = CAM_PIN_D3,
        .pin_d2         = CAM_PIN_D2,
        .pin_d1         = CAM_PIN_D1,
        .pin_d0         = CAM_PIN_D0,
        .pin_vsync      = CAM_PIN_VSYNC,
        .pin_href       = CAM_PIN_HREF,
        .pin_pclk       = CAM_PIN_PCLK,
        .xclk_freq_hz   = CAM_XCLK_HZ,
        .ledc_timer     = LEDC_TIMER_0,
        .ledc_channel   = LEDC_CHANNEL_0,
        .pixel_format   = PIXFORMAT_JPEG,
        .frame_size     = CAM_FRAMESIZE,
        .jpeg_quality   = CONFIG_W1_CAM_JPEG_QUALITY,
        // 双缓冲，别用 1。
        // fb_count=1 时：应用取走唯一那块缓冲后 DMA 无处可写、驱动停机，
        // 释放后要重启 DMA 并重新等 VSYNC 同步；偶尔同步不上，
        // esp_camera_fb_get() 就永久阻塞（实测跑十几分钟后摄像头任务彻底卡死，
        // 但采样任务还活着 —— 因为卡的不是锁，是采集）。
        // 给 2 块后 DMA 流水线一直不停，既不会卡死，也省掉重启的开销。
        .fb_count       = 2,
        // 不用 PSRAM：QVGA/VGA 的 JPEG 只有几十 KB，内部 RAM 放得下，
        // 少一个 PSRAM 初始化失败的坑（本工程没开 CONFIG_SPIRAM）。
        .fb_location    = CAMERA_FB_IN_DRAM,
        .grab_mode      = CAMERA_GRAB_WHEN_EMPTY,
        .sccb_i2c_port  = I2C_NUM_0,   // 复用 QMA7981 建的共享总线（见上方说明）
    };

    esp_err_t err = esp_camera_init(&cfg);
    if (err != ESP_OK) {
        note_err("init", err);
        ESP_LOGE(TAG, "esp_camera_init failed: %s", esp_err_to_name(err));
        ESP_LOGE(TAG, "检查: 排线是否插好 / SCCB SDA=4 SCL=5 / XCLK=15");
        return err;
    }

    sensor_t *s = esp_camera_sensor_get();
    if (s) {
        ESP_LOGI(TAG, "sensor PID=0x%04X (0x26=OV2640) VER=%d", s->id.PID, s->id.VER);
        // 画面方向按实物调；EYE 上通常不需要翻转
        s->set_vflip(s, 0);
        s->set_hmirror(s, 0);
    }

    s_ready = true;
    ESP_LOGI(TAG, "camera ready: %s, jpeg q=%d, xclk=%dMHz",
             (CAM_FRAMESIZE == FRAMESIZE_VGA) ? "VGA 640x480"
             : (CAM_FRAMESIZE == FRAMESIZE_QQVGA) ? "QQVGA 160x120"
             : "QVGA 320x240",
             CONFIG_W1_CAM_JPEG_QUALITY, CAM_XCLK_HZ / 1000000);
    return ESP_OK;
}

// 采集连续失败时调用：把驱动整个拆了重建。
// 只能救"会返回错误码"的失败；如果任务真的卡死在 esp_camera_fb_get() 里
// 出不来，只能靠板子复位（所以 fb_count 才设成 2，从源头避免那种卡死）。
esp_err_t camera_eye_recover(void)
{
    ESP_LOGW(TAG, "camera recover: deinit + reinit");
    s_ready = false;
    esp_camera_deinit();
    vTaskDelay(pdMS_TO_TICKS(200));
    return camera_eye_init();
}

esp_err_t camera_eye_capture(camera_fb_t **out)
{
    *out = NULL;
    if (!s_ready) {
        snprintf(s_last_err, sizeof s_last_err, "not-ready");
        return ESP_ERR_INVALID_STATE;
    }
    camera_fb_t *fb = esp_camera_fb_get();
    if (!fb) {
        snprintf(s_last_err, sizeof s_last_err, "fb_get-null");
        ESP_LOGW(TAG, "esp_camera_fb_get() returned NULL");
        return ESP_FAIL;
    }
    if (fb->format != PIXFORMAT_JPEG) {   // 理论上不会发生
        esp_camera_fb_return(fb);
        snprintf(s_last_err, sizeof s_last_err, "not-jpeg");
        return ESP_ERR_INVALID_STATE;
    }
    *out = fb;
    return ESP_OK;
}

void camera_eye_release(camera_fb_t *fb)
{
    if (fb) esp_camera_fb_return(fb);
}
