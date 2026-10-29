// Week3 app_main：三周功能集成在一个固件里。
//   - Week1 周期上传 + 摄像头帧上传
//   - Week2 指令通道（cmd_task 轮询 /api/cmd/pull）
//   - Week3 按键求助（help_button_task 监听 BOOT 键，POST /api/help/trigger）
//
// 联网路径：USB-C 仅做串口打印；板子走 Wi-Fi 联电脑同一网段（10.1.41.11:3001）。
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
#include "cmd_channel.h"
#include "help_button.h"

static const char *TAG = "W3";

static char s_json[640];
static uint8_t s_who_am_i = 0;
static int s_use_imu = 0;
static int s_i2c_sda = CONFIG_W1_I2C_SDA_GPIO;
static int s_i2c_scl = CONFIG_W1_I2C_SCL_GPIO;

static const int s_pin_pairs[][2] = {
    {CONFIG_W1_I2C_SDA_GPIO, CONFIG_W1_I2C_SCL_GPIO},
#if CONFIG_W1_IMU_AUTOSCAN
    {41, 42}, {47, 48}, {1, 2}, {14, 21}, {36, 37}, {33, 34}, {40, 39},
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
    if (ts <= 0) { ESP_LOGW(TAG, "skip post, NTP not synced"); return; }
    char diag[220];
    fill_net_diag(diag, sizeof diag);
    int n = snprintf(s_json, sizeof s_json,
        "{\"device_id\":\"%s\",\"ts_ms\":%lld,\"sensor\":\"mpu6050\","
        "\"ax\":%.3f,\"ay\":%.3f,\"az\":%.3f,"
        "\"gx\":%.3f,\"gy\":%.3f,\"gz\":%.3f,"
        "\"temp_c\":%.2f,%s}",
        wifi_sta_get_device_id(), (long long)ts,
        s->ax, s->ay, s->az, s->gx, s->gy, s->gz, s->temp_c, diag);
    uploader_post(CONFIG_W1_INGEST_URL, s_json, n);
}

static void post_chip_temp(float temp_c)
{
    int64_t ts = ntp_time_now_ms();
    if (ts <= 0) { ESP_LOGW(TAG, "skip post, NTP not synced"); return; }
    char diag[220];
    fill_net_diag(diag, sizeof diag);
    int n = snprintf(s_json, sizeof s_json,
        "{\"device_id\":\"%s\",\"ts_ms\":%lld,\"sensor\":\"chip_temp\","
        "\"ax\":null,\"ay\":null,\"az\":null,"
        "\"gx\":null,\"gy\":null,\"gz\":null,"
        "\"temp_c\":%.2f,%s}",
        wifi_sta_get_device_id(), (long long)ts, temp_c, diag);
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
        err = imu_mpu6050_init(&imu, 0, (gpio_num_t)sda, (gpio_num_t)scl);
        if (err == ESP_OK) {
            s_i2c_sda = sda; s_i2c_scl = scl;
            s_use_imu = 1; s_who_am_i = imu.who_am_i;
            ESP_LOGI(TAG, "IMU on SDA=%d SCL=%d WHO_AM_I=0x%02X", sda, scl, s_who_am_i);
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    if (!s_use_imu) {
        ESP_LOGW(TAG, "IMU not found, falling back to chip temp");
        if (chip_temp_init() != ESP_OK) {
            ESP_LOGE(TAG, "NO sensor available");
            while (1) vTaskDelay(pdMS_TO_TICKS(5000));
        }
    }

    imu_sample_t s = {0};
    int read_fail = 0;
    while (1) {
        int64_t t_round = esp_timer_get_time();
        if (cmd_periodic_paused()) {
            int used_ms = (int)((esp_timer_get_time() - t_round) / 1000);
            int wait_ms = CONFIG_W1_SAMPLE_MS - used_ms;
            if (wait_ms < 0) wait_ms = 0;
            vTaskDelay(pdMS_TO_TICKS(wait_ms));
            continue;
        }
        if (s_use_imu) {
            if (imu_mpu6050_read(&imu, &s) == ESP_OK) { read_fail = 0; post_imu(&s); }
            else if (++read_fail % 10 == 1) ESP_LOGW(TAG, "imu read failed (%d times)", read_fail);
        } else {
            float t = 0;
            if (chip_temp_read(&t) == ESP_OK) { read_fail = 0; post_chip_temp(t); }
            else if (++read_fail % 10 == 1) ESP_LOGW(TAG, "chip temp read failed (%d times)", read_fail);
        }
        int used_ms = (int)((esp_timer_get_time() - t_round) / 1000);
        int wait_ms = CONFIG_W1_SAMPLE_MS - used_ms;
        if (wait_ms < 0) wait_ms = 0;
        vTaskDelay(pdMS_TO_TICKS(wait_ms));
    }
}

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
        ESP_LOGE(TAG, "camera unavailable (%s)", camera_eye_last_error());
        vTaskDelete(NULL);
        return;
    }
    char url[192];
    int fails = 0, cap_fails = 0, warned_ntp = 0;
    while (1) {
        if (cmd_periodic_paused()) { vTaskDelay(pdMS_TO_TICKS(CONFIG_W1_CAM_INTERVAL_MS)); continue; }
        if (ntp_time_now_ms() <= 0) {
            if (!warned_ntp) { ESP_LOGW(TAG, "NTP not synced, holding frame"); warned_ntp = 1; }
            vTaskDelay(pdMS_TO_TICKS(CONFIG_W1_CAM_INTERVAL_MS));
            continue;
        }
        warned_ntp = 0;
        int64_t t_round = esp_timer_get_time();
        camera_fb_t *fb = NULL;
        if (camera_eye_capture(&fb) == ESP_OK) {
            cap_fails = 0;
            build_frame_url(url, sizeof url);
            int code = uploader_post_jpeg(url, fb->buf, fb->len);
            if (code == 200) fails = 0;
            else if (++fails % 5 == 1) ESP_LOGW(TAG, "frame upload failed (%d)", fails);
            camera_eye_release(fb);
        } else {
            if (++cap_fails >= 3) {
                ESP_LOGW(TAG, "capture fail x%d -> recover", cap_fails);
                cap_fails = 0;
                if (camera_eye_recover() != ESP_OK)
                    ESP_LOGE(TAG, "camera recover failed: %s", camera_eye_last_error());
            } else {
                ESP_LOGW(TAG, "camera capture failed: %s", camera_eye_last_error());
            }
        }
        int used_ms = (int)((esp_timer_get_time() - t_round) / 1000);
        int wait_ms = CONFIG_W1_CAM_INTERVAL_MS - used_ms;
        if (wait_ms < 0) wait_ms = 0;
        vTaskDelay(pdMS_TO_TICKS(wait_ms));
    }
}
#endif

// ----------------------------- Week3 按键求助 -----------------------------

// 仅用串口做本地反馈。phase 编码见 help_button.h。
// 接了 LED/蜂鸣器后，在这个回调里加 gpio_set_level / ledc_set_freq 即可。
static void help_feedback_log(char phase, const char *rid, int64_t ts_ms)
{
    const char *label = "?";
    switch (phase) {
        case 'l': label = "local_confirmed";   break;
        case 'r': label = "remote_received";   break;
        case 'v': label = "viewer_responded";  break;
        case 'c': label = "cancelled";         break;
        case 'x': label = "expired";           break;
    }
    if (rid && *rid) {
        ESP_LOGW(TAG, "[FEEDBACK] %s rid=%s ts=%lld", label, rid, (long long)ts_ms);
    } else {
        ESP_LOGW(TAG, "[FEEDBACK] %s ts=%lld", label, (long long)ts_ms);
    }
}

void app_main(void)
{
    ESP_LOGI(TAG, "Week3 firmware: wifi -> ntp -> sensors -> cmd_channel -> help_button");
    ESP_ERROR_CHECK(wifi_sta_init());
    esp_err_t cr = wifi_sta_wait_connected(30 * 1000);
    if (cr != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi not connected in 30s; reboot soon");
        for (int i = 0; i < 10; i++) vTaskDelay(pdMS_TO_TICKS(1000));
        esp_restart();
    }
    esp_netif_ip_info_t ip = wifi_sta_ip();
    ESP_LOGI(TAG, "connected: device_id=%s " IPSTR, wifi_sta_get_device_id(), IP2STR(&ip.ip));

    ntp_time_init();
    for (int i = 0; i < 20 && ntp_time_now_ms() <= 0; i++) vTaskDelay(pdMS_TO_TICKS(500));
    ESP_LOGI(TAG, "NTP ready: %lld", (long long)ntp_time_now_ms());

    uploader_init();

    // Week2：指令通道
    if (chip_temp_init() == ESP_OK) cmd_bind_temp_reader(chip_temp_read);
    cmd_task_start();

    // Week3：按键求助（与上面两路并行，共用 uploader 锁）
    if (help_button_init() == ESP_OK) {
        help_button_bind_feedback(help_feedback_log);
        help_button_start();
    } else {
        ESP_LOGE(TAG, "help button init failed; week3 trigger disabled");
    }

    xTaskCreate(sample_task, "sample", 4096, NULL, 5, NULL);
#if CONFIG_W1_CAM_ENABLE
    xTaskCreate(camera_task, "camera", 4096, NULL, 4, NULL);
#endif
}
