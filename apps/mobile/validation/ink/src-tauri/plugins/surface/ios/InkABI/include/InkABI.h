#pragma once
#include <stdint.h>

uint32_t tau_ink_filter(float *values, uint32_t count, uint32_t start,
                        uint32_t mode, float width, float response, float beta, uint32_t curve);
