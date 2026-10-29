#pragma once
#include "esp_err.h"
#include <stdbool.h>
#include <stdint.h>

// Week3：按键（或触摸）触发求助，POST /api/help/trigger。
// 本地反馈（LED/蜂鸣器/屏幕）通过回调注入，固件与 week3 服务端解耦。

// 本地反馈回调：按下按键时、从服务端拿到 request_id 时、收到回应时、被取消时各调用一次。
// phase: 'l' = local_confirmed, 'r' = remote_received, 'v' = viewer_responded,
//        'c' = cancelled (cancelled_by='wearer' 或 'viewer'), 'x' = expired
typedef void (*help_feedback_fn)(char phase, const char *request_id, int64_t ts_ms);

esp_err_t help_button_init(void);
void help_button_start(void);
void help_button_bind_feedback(help_feedback_fn fn);

// 主动触发一次（测试/触摸事件/上位机按钮），等同按下 BOOT 键。
void help_button_press_now(void);

// true 表示当前处于求助进行中（从 triggered 直到收到 viewer_responded/cancelled/expired）。
bool help_button_in_flight(void);
