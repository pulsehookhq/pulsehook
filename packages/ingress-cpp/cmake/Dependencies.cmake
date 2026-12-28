# Third-party dependencies, pinned by URL + SHA256 (no floating branches).
# Hashes were computed from the archives at packaging time; a mismatch aborts
# the configure step. Network access is required on first configure; a download
# that stalls for INACTIVITY_TIMEOUT seconds fails and is retried instead of
# hanging the build.

include(FetchContent)
include(ExternalProject)
set(FETCHCONTENT_QUIET OFF)

# --- llhttp 9.4.3 (pre-generated C sources from the release/* tag) ---------
set(LLHTTP_BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(LLHTTP_BUILD_STATIC_LIBS ON CACHE BOOL "" FORCE)
FetchContent_Declare(llhttp
  URL https://github.com/nodejs/llhttp/archive/refs/tags/release/v9.4.3.tar.gz
  URL_HASH SHA256=1eb813c7437b31a87496a1cd3ed79f00746720f5e7e29c79b42c02cb69f36c39
  INACTIVITY_TIMEOUT 60)

# --- simdjson 3.13.0 (library only; we drive our own threads) --------------
set(SIMDJSON_DEVELOPER_MODE OFF CACHE BOOL "" FORCE)
set(SIMDJSON_ENABLE_THREADS OFF CACHE BOOL "" FORCE)
set(SIMDJSON_BUILD_STATIC_LIB OFF CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF)
FetchContent_Declare(simdjson
  URL https://github.com/simdjson/simdjson/archive/refs/tags/v3.13.0.tar.gz
  URL_HASH SHA256=07a1bb3587aac18fd6a10a83fe4ab09f1100ab39f0cb73baea1317826b9f9e0d
  INACTIVITY_TIMEOUT 60)

FetchContent_MakeAvailable(llhttp simdjson)

# Treat third-party headers as system headers so -Werror applies to our code only.
foreach(_dep llhttp_static simdjson)
  if(TARGET ${_dep})
    get_target_property(_inc ${_dep} INTERFACE_INCLUDE_DIRECTORIES)
    if(_inc)
      set_target_properties(${_dep} PROPERTIES INTERFACE_SYSTEM_INCLUDE_DIRECTORIES "${_inc}")
    endif()
  endif()
endforeach()

# --- doctest 2.5.3 (tests only) --------------------------------------------
if(INGRESS_BUILD_TESTS)
  set(DOCTEST_WITH_TESTS OFF CACHE BOOL "" FORCE)
  set(DOCTEST_WITH_MAIN_IN_STATIC_LIB OFF CACHE BOOL "" FORCE)
  set(DOCTEST_NO_INSTALL ON CACHE BOOL "" FORCE)
  FetchContent_Declare(doctest
    URL https://github.com/doctest/doctest/archive/refs/tags/v2.5.3.tar.gz
    URL_HASH SHA256=174ebc4e769928959614789c5b4e9c3d0a0f81a62bb608756b127bfebfb21331
    INACTIVITY_TIMEOUT 60)
  FetchContent_MakeAvailable(doctest)
  if(TARGET doctest)
    get_target_property(_inc doctest INTERFACE_INCLUDE_DIRECTORIES)
    if(_inc)
      set_target_properties(doctest PROPERTIES INTERFACE_SYSTEM_INCLUDE_DIRECTORIES "${_inc}")
    endif()
  endif()
endif()

# --- liburing 2.14, built from source and linked statically ---------------
# liburing is configure+make (no CMake). ExternalProject runs its own build at
# build time; the imported target below points at the installed archive.
# Statically linking means the addon does not depend on a system liburing.
set(LIBURING_PREFIX ${CMAKE_BINARY_DIR}/_deps/liburing)
set(LIBURING_INSTALL ${LIBURING_PREFIX}/install)
ExternalProject_Add(liburing_ext
  URL https://github.com/axboe/liburing/archive/refs/tags/liburing-2.14.tar.gz
  URL_HASH SHA256=5f80964108981c6ad979c735f0b4877d5f49914c2a062f8e88282f26bf61de0c
  INACTIVITY_TIMEOUT 60
  PREFIX ${LIBURING_PREFIX}
  BUILD_IN_SOURCE TRUE
  CONFIGURE_COMMAND <SOURCE_DIR>/configure --prefix=${LIBURING_INSTALL} --cc=${CMAKE_C_COMPILER} --cxx=${CMAKE_CXX_COMPILER}
  BUILD_COMMAND make -C <SOURCE_DIR>/src liburing.a
  INSTALL_COMMAND make -C <SOURCE_DIR>/src install
    prefix=${LIBURING_INSTALL} includedir=${LIBURING_INSTALL}/include
    libdir=${LIBURING_INSTALL}/lib libdevdir=${LIBURING_INSTALL}/lib
  BUILD_BYPRODUCTS ${LIBURING_INSTALL}/lib/liburing.a
  LOG_DOWNLOAD ON LOG_CONFIGURE ON LOG_BUILD ON LOG_INSTALL ON
  LOG_OUTPUT_ON_FAILURE ON)

file(MAKE_DIRECTORY ${LIBURING_INSTALL}/include)
add_library(liburing::liburing STATIC IMPORTED GLOBAL)
set_target_properties(liburing::liburing PROPERTIES
  IMPORTED_LOCATION ${LIBURING_INSTALL}/lib/liburing.a
  INTERFACE_INCLUDE_DIRECTORIES ${LIBURING_INSTALL}/include)
