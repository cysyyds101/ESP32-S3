// app_main: bring up Wi-Fi, wait for IP, sync time, then:
//   - sample_task : 传感器采样 + JSON 上报（IMU 优先，否则片内温度）
//   - camera_task : 摄像头拍帧 + JPEG 上报（ESP32-S3-EYE 板载 OV2640）
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "wifi_sta.h"
#include "ntp_time.h"
#include "imu_mpu6050.h"
#include "chip_temp.h"
#include "camera_eye.h"
#include "uploader.h"

static const char *TAG = "WEEK1";

static char s_json[640];
static uint8_t s_who_am_i = 0;
static int s_use_imu = 0;
static int s_i2c_sda = CONFIG_W1_I2C_SDA_GPIO;
static int s_i2c_scl = CONFIG_W1_I2C_SCL_GPIO;

// 默认只探测 menuconfig 里配的那一对引脚（EYE 板载没有 IMU，
// 而且 41/42 是 I2S、47/48 是 LCD、40/38/39 是 SD 卡，乱探会干扰摄像头/外设）。
// 需要"换着引脚试"时打开 W1_IMU_AUTOSCAN。
static const int s_pin_pairs[][2] = {
    {CONFIG_W1_I2C_SDA_GPIO, CONFIG_W1_I2C_SCL_GPIO},
#if CONFIG_W1_IMU_AUTOSCAN
    {41, 42},
    {47, 48},
    {1, 2},
    {14, 21},
    {36, 37},
    {33, 34},
    {40, 39},
#endif
};

static void fill_net_diag(char *buf, size_t n)
{
    esp_netif_ip_info_t ip = wifi_sta_ip();
    int who = s_use_imu ? s_who_am_i : -1;
    snprintf(buf, n,
             "\"wifi_ssid\":\"%s\",\"ip\":\"" IPSTR "\",\"rssi\":%d,\"free_heap\":%u,"
             "\"who_am_i\":%d,\"i2c_sda\":%d,\"i2c_scl\":%d",
             wifi_sta_get_ssid(), IP2STR(&ip.ip), wifi_sta_get_rssi(),
             (unsigned)esp_get_free_heap_size(),
             who, s_i2c_sda, s_i2c_scl);
}

static void post_imu(const imu_sample_t *s)
{
    int64_t ts = ntp_time_now_ms();
    if (ts <= 0) {
        ESP_LOGW(TAG, "skip post, NTP not synced");
        return;
    }
    char diag[220];
    fill_net_diag(diag, sizeof diag);
    int n = snprintf(s_json, sizeof s_json,
        "{\"device_id\":\"%s\",\"ts_ms\":%lld,\"sensor\":\"mpu6050\","
        "\"ax\":%.3f,\"ay\":%.3f,\"az\":%.3f,"
        "\"gx\":%.3f,\"gy\":%.3f,\"gz\":%.3f,"
        "\"temp_c\":%.2f,%s}",
        wifi_sta_get_device_id(), (long long)ts,
        s->ax, s->ay, s->az, s->gx, s->gy, s->gz, s->temp_c, diag);
    ESP_LOGI(TAG, "SAMPLE %s", s_json);
    uploader_post(CONFIG_W1_INGEST_URL, s_json, n);
}

static void post_chip_temp(float temp_c)
{
    int64_t ts = ntp_time_now_ms();
    if (ts <= 0) {
        ESP_LOGW(TAG, "skip post, NTP not synced");
        return;
    }
    char diag[220];
    fill_net_diag(diag, sizeof diag);
    int n = snprintf(s_json, sizeof s_json,
        "{\"device_id\":\"%s\",\"ts_ms\":%lld,\"sensor\":\"chip_temp\","
        "\"ax\":null,\"ay\":null,\"az\":null,"
        "\"gx\":null,\"gy\":null,\"gz\":null,"
        "\"temp_c\":%.2f,%s}",
        wifi_sta_get_device_id(), (long long)ts, temp_c, diag);
    ESP_LOGI(TAG, "SAMPLE %s", s_json);
    uploader_post(CONFIG_W1_INGEST_URL, s_json, n);
}

static void sample_task(void *arg)
{
    imu_mpu6050_t imu;
    esp_err_t err = ESP_FAIL;
    size_t npairs = sizeof(s_pin_pairs) / sizeof(s_pin_pairs[0]);
    for (size_t i = 0; i < npairs; i++) {
        int sda = s_pin_pairs[i][0];
        int scl = s_pin_pairs[i][1];
        if (sda < 0 || scl < 0 || sda == scl) continue;
        ESP_LOGI(TAG, "try I2C SDA=%d SCL=%d", sda, scl);
        err = imu_mpu6050_init(&imu, 0, (gpio_num_t)sda, (gpio_num_t)scl);
        if (err == ESP_OK) {
            s_i2c_sda = sda;
            s_i2c_scl = scl;
            s_use_imu = 1;
            s_who_am_i = imu.who_am_i;
            ESP_LOGI(TAG, "IMU ready on SDA=%d SCL=%d WHO_AM_I=0x%02X", sda, scl, s_who_am_i);
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }

    if (!s_use_imu) {
        ESP_LOGW(TAG, "IMU not found on SDA=%d SCL=%d -- falling back to chip temperature",
                 CONFIG_W1_I2C_SDA_GPIO, CONFIG_W1_I2C_SCL_GPIO);
        ESP_LOGW(TAG, "ESP32-S3-EYE has no on-board IMU; wire an MPU6050 to use ax/ay/az.");
        if (chip_temp_init() != ESP_OK) {
            ESP_LOGE(TAG, "NO sensor available; page will stay 未更新");
            while (1) vTaskDelay(pdMS_TO_TICKS(5000));
        }
    }

    imu_sample_t s = {0};
    int read_fail = 0;
    while (1) {
        // 和 camera_task 一样：周期按"整轮"算，采集 + 上传之后只补剩下的时间。
        // 直接 vTaskDelay(SAMPLE_MS) 的话，实际周期会多出一次 POST 的耗时
        // （实测 1000ms 配置跑出 ~1100ms）。
        int64_t t_round = esp_timer_get_time();

        if (s_use_imu) {
            if (imu_mpu6050_read(&imu, &s) == ESP_OK) {
                read_fail = 0;
                post_imu(&s);
            } else if (++read_fail % 10 == 1) {
                ESP_LOGW(TAG, "imu read failed (%d times)", read_fail);
            }
        } else {
            float t = 0;
            if (chip_temp_read(&t) == ESP_OK) {
                read_fail = 0;
                post_chip_temp(t);
            } else if (++read_fail % 10 == 1) {
                ESP_LOGW(TAG, "chip temp read failed (%d times)", read_fail);
            }
        }

        int used_ms = (int)((esp_timer_get_time() - t_round) / 1000);
        int wait_ms = CONFIG_W1_SAMPLE_MS - used_ms;
        if (wait_ms < 0) wait_ms = 0;   // 网络卡顿时本轮超时，不补睡
        vTaskDelay(pdMS_TO_TICKS(wait_ms));
    }
}

// ---------------------------------------------------------------- camera ----

// 从 W1_INGEST_URL 推导帧上传地址（/api/ingest -> /api/frame），
// 这样用户只需要配一个服务器地址。
static void build_frame_url(char *out, size_t n)
{
    const char *ing = CONFIG_W1_INGEST_URL;
    const char *suffix = strstr(ing, "/api/ingest");
    size_t base = suffix ? (size_t)(suffix - ing) : strlen(ing);
    while (base > 0 && ing[base - 1] == '/') base--;

    snprintf(out, n, "%.*s/api/frame?device=%s&ts_ms=%lld",
             (int)base, ing, wifi_sta_get_device_id(), (long long)ntp_time_now_ms());
}

#if CONFIG_W1_CAM_ENABLE
static void camera_task(void *arg)
{
    if (camera_eye_init() != ESP_OK) {
        // 失败不重启：网页摄像头那一栏会停在"未更新"，串口给出原因。
        ESP_LOGE(TAG, "camera unavailable (%s) -- camera panel will show 未更新",
                 camera_eye_last_error());
        vTaskDelete(NULL);
        return;
    }

    char url[192];
    int fails = 0;
    int cap_fails = 0;
    int warned_ntp = 0;
    while (1) {
        // NTP 没同步时 ntp_time_now_ms() 返回 -1，帧里就会带上 ts_ms=-1：
        // 网页算不出新鲜度（会显示成"未更新 · 1789096...s"），
        // 而且它当缓存串用（?t=-1）永远不变，浏览器不会重新拉图。
        // JSON 那条路本来就有这个守卫，摄像头这条之前漏了。
        if (ntp_time_now_ms() <= 0) {
            if (!warned_ntp) {
                ESP_LOGW(TAG, "NTP not synced yet, holding off frame upload");
                warned_ntp = 1;
            }
            vTaskDelay(pdMS_TO_TICKS(CONFIG_W1_CAM_INTERVAL_MS));
            continue;
        }
        warned_ntp = 0;

        // 周期按"整轮"算：采集 + 上传之后只补剩下的时间。
        // 如果直接 vTaskDelay(INTERVAL)，实际周期会变成
        // INTERVAL + 采集耗时 + 上传耗时（实测 5.0s 配置跑出 5.85s）。
        int64_t t_round = esp_timer_get_time();

        camera_fb_t *fb = NULL;
        if (camera_eye_capture(&fb) == ESP_OK) {
            cap_fails = 0;
            build_frame_url(url, sizeof url);
            int code = uploader_post_jpeg(url, fb->buf, fb->len);
            if (code == 200) fails = 0;
            else if (++fails % 5 == 1) ESP_LOGW(TAG, "frame upload failed (%d times)", fails);
            camera_eye_release(fb);
        } else {
            // 采集连错 3 次就把驱动拆了重建（能救"返回错误"的失败；
            // 真卡在 fb_get 里出不来只能复位板子 —— 靠 fb_count=2 从源头避免）。
            if (++cap_fails >= 3) {
                ESP_LOGW(TAG, "capture failed %d times (%s) -> recovering camera",
                         cap_fails, camera_eye_last_error());
                cap_fails = 0;
                if (camera_eye_recover() != ESP_OK)
                    ESP_LOGE(TAG, "camera recover failed: %s", camera_eye_last_error());
            } else {
                ESP_LOGW(TAG, "camera capture failed: %s", camera_eye_last_error());
            }
        }

        int used_ms = (int)((esp_timer_get_time() - t_round) / 1000);
        int wait_ms = CONFIG_W1_CAM_INTERVAL_MS - used_ms;
        if (wait_ms < 0) wait_ms = 0;   // 网络卡顿时本轮超时，不补睡，立刻进下一轮
        vTaskDelay(pdMS_TO_TICKS(wait_ms));
    }
}
#endif

void app_main(void)
{
    ESP_ERROR_CHECK(wifi_sta_init());
    esp_err_t cr = wifi_sta_wait_connected(30 * 1000);
    if (cr != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi not connected in 30s; rebooting soon.");
        for (int i = 0; i < 10; i++) vTaskDelay(pdMS_TO_TICKS(1000));
        esp_restart();
    }
    esp_netif_ip_info_t ip = wifi_sta_ip();
    ESP_LOGI(TAG, "connected: device_id=%s " IPSTR,
             wifi_sta_get_device_id(), IP2STR(&ip.ip));

    ntp_time_init();
    // wait for NTP, but don't block forever: post() will skip until synced.
    for (int i = 0; i < 20 && ntp_time_now_ms() <= 0; i++) vTaskDelay(pdMS_TO_TICKS(500));
    ESP_LOGI(TAG, "NTP ready: %lld", (long long)ntp_time_now_ms());

    // 上传互斥锁要在起任务之前建好（采样和摄像头两个任务共用 Wi-Fi）
    uploader_init();

    xTaskCreate(sample_task, "sample", 4096, NULL, 5, NULL);

#if CONFIG_W1_CAM_ENABLE
    // 摄像头任务优先级略低，别抢采样上报的 Wi-Fi 时间片。
    xTaskCreate(camera_task, "camera", 4096, NULL, 4, NULL);
#endif
}
