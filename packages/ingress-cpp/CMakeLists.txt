cmake_minimum_required(VERSION 3.24)
project(pulsehook_ingress VERSION 0.1.0 LANGUAGES C CXX)

# ---------------------------------------------------------------------------
# PulseHook native ingress (ADR-002/003/004/005).
#   ingress_core       pure C++20, no Node-API: HTTP framing (llhttp), routing,
#                      JSON inspection (simdjson), buffer accounting, event
#                      loops (io_uring / epoll), connection state machine.
#   pulsehook_ingress  Node-API addon wrapping ingress_core (cmake-js only).
#   ingress_tests      doctest suites; run under ASan+UBSan and TSan presets.
#   ingress_bench      native microbenchmarks (docs/performance.md).
#   *_fuzz             libFuzzer targets (clang; `fuzz` preset, CI `fuzz` job).
# ---------------------------------------------------------------------------

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_C_STANDARD 11)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

if(NOT CMAKE_SYSTEM_NAME STREQUAL "Linux")
  message(FATAL_ERROR "The native ingress targets Linux only (io_uring/epoll). Use INGRESS_MODE=node elsewhere.")
endif()

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE RelWithDebInfo CACHE STRING "Build type" FORCE)
endif()

if(DEFINED CMAKE_JS_VERSION)
  set(_ingress_addon_default ON)
else()
  set(_ingress_addon_default OFF)
endif()
option(INGRESS_BUILD_ADDON "Build the Node-API addon (must be driven by cmake-js)" ${_ingress_addon_default})
option(INGRESS_BUILD_TESTS "Build the doctest suites" ON)
option(INGRESS_BUILD_BENCH "Build the native microbenchmarks" OFF)
option(INGRESS_BUILD_FUZZ "Build the libFuzzer targets (clang only)" OFF)
set(INGRESS_SANITIZER "" CACHE STRING "Sanitizer configuration: '' | asan-ubsan | tsan")
set_property(CACHE INGRESS_SANITIZER PROPERTY STRINGS "" "asan-ubsan" "tsan")

if(INGRESS_BUILD_FUZZ)
  if(NOT CMAKE_CXX_COMPILER_ID MATCHES "Clang" OR NOT CMAKE_C_COMPILER_ID MATCHES "Clang")
    message(FATAL_ERROR "INGRESS_BUILD_FUZZ=ON requires clang (libFuzzer); use the 'fuzz' preset")
  endif()
  # Coverage feedback and ASan for everything on the input path, including
  # llhttp and simdjson, so set before the dependencies are declared. Only
  # the fuzz executables link the libFuzzer runtime (-fsanitize=fuzzer).
  add_compile_options(-fsanitize=fuzzer-no-link,address -fno-omit-frame-pointer)
  add_link_options(-fsanitize=address)
endif()

include(cmake/Dependencies.cmake)
find_package(Threads REQUIRED)

# Warnings are errors for our code only; third-party headers are consumed as
# SYSTEM includes so their diagnostics cannot break the build.
function(ingress_apply_strict_flags target)
  target_compile_options(${target} PRIVATE
    -Wall -Wextra -Wpedantic -Wshadow -Wcast-align -Wnon-virtual-dtor -Woverloaded-virtual
    -Wnull-dereference -Wformat=2 -Werror -fno-strict-aliasing -fstack-protector-strong)
  if(INGRESS_SANITIZER STREQUAL "asan-ubsan")
    target_compile_options(${target} PUBLIC -fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer -g)
    target_link_options(${target} PUBLIC -fsanitize=address,undefined)
  elseif(INGRESS_SANITIZER STREQUAL "tsan")
    target_compile_options(${target} PUBLIC -fsanitize=thread -fno-omit-frame-pointer -g)
    target_link_options(${target} PUBLIC -fsanitize=thread)
  elseif(NOT INGRESS_SANITIZER STREQUAL "")
    message(FATAL_ERROR "Unknown INGRESS_SANITIZER '${INGRESS_SANITIZER}'")
  endif()
endfunction()

# ---------------------------------------------------------------------------
add_library(ingress_core STATIC
  src/core/buffer_budget.cpp
  src/core/http_parser.cpp
  src/core/router.cpp
  src/core/json_inspector.cpp
  src/core/response.cpp
  src/core/event_loop.cpp
  src/core/epoll_loop.cpp
  src/core/io_uring_loop.cpp
  src/core/server.cpp
)
target_include_directories(ingress_core PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/src)
target_link_libraries(ingress_core PUBLIC llhttp::llhttp simdjson liburing::liburing Threads::Threads)
add_dependencies(ingress_core liburing_ext)
ingress_apply_strict_flags(ingress_core)

# ---------------------------------------------------------------------------
if(INGRESS_BUILD_ADDON)
  if(NOT DEFINED CMAKE_JS_INC)
    message(FATAL_ERROR "INGRESS_BUILD_ADDON=ON requires configuring through cmake-js (it supplies the Node headers)")
  endif()
  execute_process(
    COMMAND node -p "require('node-addon-api').include_dir"
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
    OUTPUT_VARIABLE NODE_ADDON_API_DIR
    OUTPUT_STRIP_TRAILING_WHITESPACE
    COMMAND_ERROR_IS_FATAL ANY)
  add_library(${PROJECT_NAME} SHARED src/addon/addon.cpp ${CMAKE_JS_SRC})
  set_target_properties(${PROJECT_NAME} PROPERTIES PREFIX "" SUFFIX ".node")
  target_include_directories(${PROJECT_NAME} SYSTEM PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR})
  target_compile_definitions(${PROJECT_NAME} PRIVATE
    NAPI_VERSION=8
    NAPI_CPP_EXCEPTIONS
    NODE_ADDON_API_DISABLE_DEPRECATED)
  target_link_libraries(${PROJECT_NAME} PRIVATE ingress_core ${CMAKE_JS_LIB})
  # Node's own binary exports llhttp and simdjson symbols with different
  # versions/ABIs. Without this, the dynamic linker would bind our calls to
  # Node's copies (llhttp_settings_t layout mismatch -> silently wrong
  # callbacks). -Bsymbolic resolves references inside the addon to the
  # addon's definitions; --exclude-libs keeps the vendored symbols private.
  target_link_options(${PROJECT_NAME} PRIVATE -Wl,-Bsymbolic -Wl,--exclude-libs,ALL -Wl,--as-needed)
  set_target_properties(${PROJECT_NAME} PROPERTIES
    C_VISIBILITY_PRESET hidden
    CXX_VISIBILITY_PRESET hidden
    VISIBILITY_INLINES_HIDDEN ON)
  ingress_apply_strict_flags(${PROJECT_NAME})
endif()

# ---------------------------------------------------------------------------
if(INGRESS_BUILD_TESTS)
  enable_testing()
  add_executable(ingress_tests
    tests/test_main.cpp
    tests/buffer_budget_test.cpp
    tests/http_parser_test.cpp
    tests/router_test.cpp
    tests/json_inspector_test.cpp
    tests/mutation_test.cpp
    tests/timer_heap_test.cpp
    tests/server_test.cpp
  )
  target_link_libraries(ingress_tests PRIVATE ingress_core doctest::doctest)
  ingress_apply_strict_flags(ingress_tests)
  add_test(NAME ingress_tests COMMAND ingress_tests --no-intro)
endif()

if(INGRESS_BUILD_BENCH)
  add_executable(ingress_bench bench/parse_bench.cpp)
  target_link_libraries(ingress_bench PRIVATE ingress_core)
  ingress_apply_strict_flags(ingress_bench)
endif()

# Coverage-guided fuzzing (libFuzzer). Run by the CI `fuzz` job; seeds and
# the dictionary live in fuzz/.
if(INGRESS_BUILD_FUZZ)
  foreach(_fuzz http_request_fuzz json_inspector_fuzz)
    add_executable(${_fuzz} fuzz/${_fuzz}.cpp)
    target_link_libraries(${_fuzz} PRIVATE ingress_core)
    ingress_apply_strict_flags(${_fuzz})
    target_compile_options(${_fuzz} PRIVATE -fsanitize=fuzzer)
    target_link_options(${_fuzz} PRIVATE -fsanitize=fuzzer)
  endforeach()
endif()
