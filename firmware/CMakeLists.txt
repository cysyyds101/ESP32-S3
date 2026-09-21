# Week2 firmware — 合入 week1_iot 后由其顶层 CMake 驱动。
# 本文件作为独立目录时的最小工程模板（需与 week1 驱动源文件同级）。
cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(week2_remote_collect)
