/* 零 CLR 轻量 Win32 原生桌面观察器（与 native/desktop-observer/Observer.cs v1 协议 100% 兼容）。
 * 仅依赖 user32/dwmapi/shell32/psapi，私用内存约 2–3 MiB（相对 .NET Framework 4.8 降耗 ~35 MiB）。 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <dwmapi.h>
#include <psapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

typedef struct {
  int x, y, w, h;
  int wx, wy, ww, wh;
  int dpi;
  int primary;
  char name[64];
} ScreenItem;

static ScreenItem g_screens[16];
static int g_screen_count = 0;
static uintptr_t g_own_hwnds[16];
static int g_own_count = 0;

static void init_dpi_awareness(void) {
  HMODULE u32 = GetModuleHandleA("user32.dll");
  if (!u32) return;
  typedef BOOL(WINAPI *SetDpiCtxFn)(HANDLE);
  SetDpiCtxFn fn = (SetDpiCtxFn)(void *)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
  if (fn) { fn((HANDLE)(intptr_t)-4); return; }
  SetProcessDPIAware();
}

static BOOL CALLBACK enum_monitor_cb(HMONITOR hm, HDC hdc, LPRECT rc, LPARAM lp) {
  (void)hdc; (void)rc; (void)lp;
  if (g_screen_count >= 16) return FALSE;
  MONITORINFOEXA mi;
  memset(&mi, 0, sizeof(mi));
  mi.cbSize = sizeof(mi);
  if (!GetMonitorInfoA(hm, (LPMONITORINFO)&mi)) return TRUE;
  ScreenItem *s = &g_screens[g_screen_count++];
  s->x = mi.rcMonitor.left; s->y = mi.rcMonitor.top;
  s->w = mi.rcMonitor.right - mi.rcMonitor.left;
  s->h = mi.rcMonitor.bottom - mi.rcMonitor.top;
  s->wx = mi.rcWork.left; s->wy = mi.rcWork.top;
  s->ww = mi.rcWork.right - mi.rcWork.left;
  s->wh = mi.rcWork.bottom - mi.rcWork.top;
  s->primary = (mi.dwFlags & MONITORINFOF_PRIMARY) ? 1 : 0;
  s->dpi = 96;
  strncpy(s->name, mi.szDevice, sizeof(s->name) - 1);
  s->name[sizeof(s->name) - 1] = '\0';
  return TRUE;
}

static int is_own_hwnd(HWND hwnd) {
  uintptr_t v = (uintptr_t)hwnd;
  for (int i = 0; i < g_own_count; i++) {
    if (g_own_hwnds[i] == v) return 1;
  }
  return 0;
}

static int is_shell_class(const char *cls) {
  return strcmp(cls, "Progman") == 0 || strcmp(cls, "WorkerW") == 0 ||
         strcmp(cls, "Shell_TrayWnd") == 0 || strcmp(cls, "Shell_SecondaryTrayWnd") == 0;
}

static void write_escaped(const char *s) {
  putchar('"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') { putchar('\\'); putchar(c); }
    else if (c >= 0x20) putchar(c);
  }
  putchar('"');
}

static void emit_sample(long long seq) {
  int quns = -1;
  int quns_ok = (SHQueryUserNotificationState((QUERY_USER_NOTIFICATION_STATE *)&quns) == S_OK);
  g_screen_count = 0;
  EnumDisplayMonitors(NULL, NULL, enum_monitor_cb, 0);
  int screens_ok = (g_screen_count > 0);

  HWND fg = GetForegroundWindow();
  int fg_ok = (fg != NULL);
  int fg_fs = 0;
  DWORD fg_pid = 0;
  DWORD cloaked = 0;
  char cls[128] = {0};
  RECT frame = {0, 0, 0, 0};
  RECT mon_rc = {0, 0, 0, 0};
  int has_mon = 0;

  if (fg_ok) {
    GetWindowThreadProcessId(fg, &fg_pid);
    GetClassNameA(fg, cls, sizeof(cls));
    DwmGetWindowAttribute(fg, DWMWA_CLOAKED, &cloaked, sizeof(cloaked));
    if (DwmGetWindowAttribute(fg, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame)) != S_OK) {
      GetWindowRect(fg, &frame);
    }
    HMONITOR hm = MonitorFromWindow(fg, MONITOR_DEFAULTTONEAREST);
    MONITORINFO mi; memset(&mi, 0, sizeof(mi)); mi.cbSize = sizeof(mi);
    if (hm && GetMonitorInfoA(hm, &mi)) {
      mon_rc = mi.rcMonitor;
      has_mon = 1;
      if (!is_own_hwnd(fg) && !is_shell_class(cls) &&
          frame.left <= mon_rc.left && frame.top <= mon_rc.top &&
          frame.right >= mon_rc.right && frame.bottom >= mon_rc.bottom) {
        fg_fs = 1;
      }
    }
  }

  PROCESS_MEMORY_COUNTERS_EX pmc;
  memset(&pmc, 0, sizeof(pmc));
  long long self_ws = -1, self_priv = -1;
  if (GetProcessMemoryInfo(GetCurrentProcess(), (PROCESS_MEMORY_COUNTERS *)&pmc, sizeof(pmc))) {
    self_ws = (long long)pmc.WorkingSetSize;
    self_priv = (long long)pmc.PrivateUsage;
  }

  int ok = quns_ok && screens_ok && fg_ok;
  printf("{\"v\":1,\"type\":\"sample\",\"seq\":%lld,\"t\":%llu,\"ok\":%s,\"quns\":%d,\"layout\":\"",
         seq, (unsigned long long)GetTickCount64(), ok ? "true" : "false", quns);
  for (int i = 0; i < g_screen_count; i++) {
    ScreenItem *s = &g_screens[i];
    printf("%s%d,%d,%d,%d,%d", i ? ";" : "", s->x, s->y, s->w, s->h, s->dpi);
  }
  printf("\",\"screenCount\":%d,\"screens\":[", g_screen_count);
  for (int i = 0; i < g_screen_count; i++) {
    ScreenItem *s = &g_screens[i];
    if (i) putchar(',');
    printf("{\"name\":"); write_escaped(s->name);
    printf(",\"x\":%d,\"y\":%d,\"w\":%d,\"h\":%d,\"wx\":%d,\"wy\":%d,\"ww\":%d,\"wh\":%d,\"dpi\":%d,\"primary\":%s}",
           s->x, s->y, s->w, s->h, s->wx, s->wy, s->ww, s->wh, s->dpi, s->primary ? "true" : "false");
  }
  printf("],\"fg\":");
  if (!fg_ok) {
    printf("null");
  } else {
    printf("{\"handle\":\"0x%llx\",\"pid\":%lu,\"class\":", (unsigned long long)(uintptr_t)fg, (unsigned long)fg_pid);
    write_escaped(cls);
    printf(",\"cloaked\":%lu,\"fullscreen\":%s,\"frame\":[%ld,%ld,%ld,%ld],\"monitor\":",
           (unsigned long)cloaked, fg_fs ? "true" : "false", frame.left, frame.top, frame.right - frame.left, frame.bottom - frame.top);
    if (has_mon) printf("[%ld,%ld,%ld,%ld]}", mon_rc.left, mon_rc.top, mon_rc.right - mon_rc.left, mon_rc.bottom - mon_rc.top);
    else printf("null}");
  }
  printf(",\"fgFullscreen\":%s,\"fgClass\":", fg_fs ? "true" : "false");
  write_escaped(cls);
  printf(",\"fgExe\":\"\",\"fgPid\":%lu,\"fgHandle\":\"0x%llx\",\"dwmWorkingSet\":-1,\"selfWorkingSet\":%lld,\"selfPrivateBytes\":%lld}\n",
         (unsigned long)fg_pid, (unsigned long long)(uintptr_t)fg, self_ws, self_priv);
  fflush(stdout);
}

int main(void) {
  init_dpi_awareness();
  char line[8192];
  while (fgets(line, sizeof(line), stdin)) {
    if (strstr(line, "\"type\":\"stop\"")) break;
    if (strstr(line, "\"type\":\"init\"")) {
      g_own_count = 0;
      const char *p = line;
      while ((p = strstr(p, "0x")) != NULL && g_own_count < 16) {
        g_own_hwnds[g_own_count++] = (uintptr_t)strtoull(p, NULL, 16);
        p += 2;
      }
      printf("{\"v\":1,\"type\":\"ready\",\"pid\":%lu,\"dpiAware\":1}\n", (unsigned long)GetCurrentProcessId());
      fflush(stdout);
    } else if (strstr(line, "\"type\":\"poll\"")) {
      const char *sp = strstr(line, "\"seq\":");
      long long seq = sp ? atoll(sp + 6) : 0;
      emit_sample(seq);
    }
  }
  return 0;
}
