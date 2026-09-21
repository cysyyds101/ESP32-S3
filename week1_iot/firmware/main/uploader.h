#pragma once
#include "esp_err.h"
#include <stddef.h>
#include <stdint.h>

// 建上传互斥锁。必须在创建采样/摄像头任务之前调用一次。
void uploader_init(void);

// JSON 文本上报（传感器读数）
void uploader_post(const char *url, const char *body, int len);

// 二进制 JPEG 上报（摄像头帧），Content-Type: image/jpeg
// 返回 HTTP 状态码；<0 表示传输层失败。
int uploader_post_jpeg(const char *url, const uint8_t *data, size_t len);
