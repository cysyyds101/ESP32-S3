// Week2 app_main 集成骨架 — 沿用 week1 驱动流程。
// 完整编译请将 main/ 下文件合入 week1_iot/firmware/main/，或使用本目录 CMake 作为模板。
//
// sample_task 伪代码（合入 week1 后）：
//   if (cmd_periodic_paused()) { /* 只延迟，不 uploader_post */ }
//   else { /* 正常采样 + uploader_post */ }
//
// 传感器就绪后：cmd_bind_temp_reader(chip_temp_read); cmd_task_start();

#include <stdio.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "wifi_sta.h"
#include "ntp_time.h"
#include "uploader.h"
#include "cmd_channel.h"
#include "chip_temp.h"

static const char *TAG = "WEEK2";

void app_main(void)
{
    ESP_LOGI(TAG, "Week2 remote-collect: wifi → ntp → bind sensor → cmd_task");
    wifi_sta_init();
    uploader_init();

    // 等待 Wi-Fi / NTP（与 week1 相同：poll wifi_sta_ready / ntp_time_now_ms）
    while (!wifi_sta_ready()) vTaskDelay(pdMS_TO_TICKS(200));
    int waits = 0;
    while (ntp_time_now_ms() <= 0 && waits++ < 40) vTaskDelay(pdMS_TO_TICKS(250));

    if (chip_temp_init() == ESP_OK) {
        cmd_bind_temp_reader(chip_temp_read);
    }
    cmd_task_start();

    // week1 的 sample_task 在此处创建；循环内检查：
    //   if (cmd_periodic_paused()) { vTaskDelay(...); continue; }
    while (1) {
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
}
