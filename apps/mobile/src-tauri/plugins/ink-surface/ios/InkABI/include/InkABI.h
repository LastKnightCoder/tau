#pragma once
#include <stdint.h>

uint32_t tau_ink_filter(float *values, uint32_t count, uint32_t start,
                        uint32_t mode, float width, float response, float beta, uint32_t curve);

uint32_t tau_ink_shortened_line(const float *input, uint32_t count, float x, float y, float diameter);

uint32_t tau_ink_fit_shape(const float *input, uint32_t count, float zoom,
                           float *out, uint32_t capacity);

uint32_t tau_ink_envelope(const float *input, uint32_t count, uint32_t previous, uint32_t mode,
                          float *out, uint32_t capacity, uint32_t *stable);
