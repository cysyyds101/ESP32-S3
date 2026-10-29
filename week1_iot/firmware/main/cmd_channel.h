#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

// Week2：远程采集指令通道（HTTP 轮询，复用 week1 uploader，不重写底层协议）
typedef esp_err_t (*cmd_read_temp_fn)(float *out_c);

void cmd_task_start(void);
bool cmd_periodic_paused(void);
void cmd_bind_temp_reader(cmd_read_temp_fn fn);
uint32_t cmd_next_sample_seq(void);
const char *cmd_boot_id(void);
