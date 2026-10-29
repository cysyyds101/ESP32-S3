#pragma once
#include "esp_err.h"
#include <stdint.h>

void     ntp_time_init(void);
int      ntp_time_synced(void);
int64_t  ntp_time_now_ms(void);
