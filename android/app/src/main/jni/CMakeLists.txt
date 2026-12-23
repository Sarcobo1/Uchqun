# PocketPal application CMake.
#
# Why this file exists at all: dropping `externalNativeBuild.cmake.path`
# in build.gradle disables the React Native plugin's auto-injection of
# its default-app-setup CMakeLists, so we own the `appmodules` library
# from here on. The `include(...)` below is what keeps autolinking,
# TurboModule registration, and prefab linkage to libreactnative.so
# working — i.e. it's what makes the app boot.
#
# Why our extra source lives in a subdirectory: RN's template at
# default-app-setup/ReactNative-application.cmake does
# `file(GLOB *.cpp)` non-recursively in this directory, treating the
# presence of any *.cpp here as "user owns OnLoad.cpp too." Keeping
# `hardware_info.cpp` under src/ leaves that glob empty so the upstream
# default-app-setup/OnLoad.cpp (PlatformConstants + autolinked
# TurboModules + Fabric registry) keeps being picked up. We then add
# our source explicitly via `target_sources` after the include.
# Net effect: no vendored Meta code, nothing to resync on RN bumps.

cmake_minimum_required(VERSION 3.13)

# Library name expected by RN; do not rename — SoLoader maps it at startup.
project(appmodules)

include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

target_sources(${CMAKE_PROJECT_NAME} PRIVATE
  src/hardware_info.cpp
  mnn/mnn_llm_jni.cpp
)

# MNN-LLM prebuilt libraries (official MNN 3.6.2 release, arm64-v8a only).
# The release archive ships armv7/arm64 only; x86_64 builds compile the JNI
# bridge as a stub that reports the engine as unavailable.
set(POCKETPAL_MNN_LIB_DIR
  "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}")
if(ANDROID_ABI STREQUAL "arm64-v8a"
   AND EXISTS "${POCKETPAL_MNN_LIB_DIR}/libllm.so"
   AND EXISTS "${POCKETPAL_MNN_LIB_DIR}/libMNN.so")
  set(POCKETPAL_MNN_ENABLED TRUE)
else()
  set(POCKETPAL_MNN_ENABLED FALSE)
endif()

if(POCKETPAL_MNN_ENABLED)
  message(STATUS "MNN-LLM: linking prebuilt libraries from ${POCKETPAL_MNN_LIB_DIR}")
  target_compile_definitions(${CMAKE_PROJECT_NAME} PRIVATE POCKETPAL_HAS_MNN=1)
  target_include_directories(${CMAKE_PROJECT_NAME} PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/mnn/include")
  target_link_directories(${CMAKE_PROJECT_NAME} PRIVATE "${POCKETPAL_MNN_LIB_DIR}")
  target_link_libraries(${CMAKE_PROJECT_NAME}
    llm
    MNN
    MNN_Express
    MNN_CL
    MNN_Vulkan
    MNNAudio
    MNNOpenCV
  )
else()
  message(STATUS "MNN-LLM: not available for ${ANDROID_ABI}; building stub bridge")
endif()

find_library(log-lib log)
target_link_libraries(${CMAKE_PROJECT_NAME} ${log-lib})
