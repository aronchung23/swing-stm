# 在板子上設硬體中斷點，記錄函式真正的執行順序。只看、不改韌體；最後重開機。
# 位址是韌體 26（build-wifi/racket.elf）的，換韌體要重查。用法：python trace.py run [ST-LINK 序號]
import subprocess, sys, re, time
from paths import *
G = {
 '取樣': [('0x08000ef4','osSemaphoreAcquire(sem_drdy)'),('EXTI15_10_IRQHandler','EXTI15_10_IRQHandler'),('0x08000f08','imu_read_raw'),('HAL_I2C_MemRxCpltCallback','HAL_I2C_MemRxCpltCallback'),('0x08000f7c','osMessageQueuePut(q_samples)'),('0x08001598','dsp 拿到 q_samples')],
 '運算': [('0x08001598','dsp 拿到 q_samples'),('0x08001604','filter_process'),('0x08001648','osMessageQueueGet(q_cmd)'),('0x08001802','ahrs_update'),('0x0800182a','swing_update'),('app_post','app_post')],
 '是一拍': [('0x0800182e','swing_update 回傳'),('capture_window','capture_window'),('gesture_on_swing','gesture_on_swing'),('dtw_classify','dtw_classify'),('app_post','app_post'),('0x08001cd2','osThreadFlagsSet(th_ui)')],
 '連線': [('0x0800d404','store_wifi_load'),('0x0800da6e','join'),('say_hello','find_pc: say_hello'),('0x0800dd9a','find_pc 找到電腦'),('0x0800de3e','stream: osMessageQueueGet'),('0x0800df78','stream: send_frame')],
 '傳送': [('0x0800de3e','osMessageQueueGet(samples)'),('0x0800de90','app_format_msg'),('0x0800df26','memcpy(previous)'),('0x0800df78','send_frame'),('DMA2_Channel2_IRQHandler','DMA2_Channel2_IRQHandler'),('EXTI1_IRQHandler','EXTI1_IRQHandler')],
 '指令': [('0x0800260e','osThreadFlagsWait'),('0x08005384','USART1 中斷 osThreadFlagsSet'),('0x08002488','uart_getc 拿到字'),('0x080024b0','app_command'),('0x08001654','dsp 拿到 q_cmd'),('post_train_status','執行指令')],
}
N = {'取樣': 72, '運算': 72, '是一拍': 14, '連線': 26, '傳送': 60, '指令': 30}
def script():
    o = ['set pagination off','set confirm off','set architecture armv7e-m','target remote localhost:61299','set $cnt = 0','set *(unsigned*)0xE0042004 = 7']
    def group(name, first=None):
        o.append(f'echo \\n@@{name}\\n'); o.append('set $cnt = 0')
        for a, lab in G[name]:
            loc = a if a.startswith('0x') else None
            o.append(f'hbreak *{a}' if loc else f'hbreak *{SYM[a]:#x}')
            extra = ['set $r0 = 3'] if (name == '是一拍' and a == '0x0800182e') else []
            o.extend(['commands','silent',f'printf "%u %s\\n", *(unsigned*)0x40000024, "{IDS[name][lab]}"',*extra,'set $cnt = $cnt + 1',f'if $cnt < {N[name]}','continue','end','end'])
        o.append('continue'); o.append('delete')
    group('取樣'); group('運算')
    o.append('shell touch build/go')
    group('指令')
    o.append('shell rm -f build/go')
    o += ['echo \\n@@重開\\n','monitor reset']
    # 「是一拍」：重開機、還沒連上網路時，讓 swing_update 回傳「是」，看後面怎麼走（不會送到遊戲）
    o += [f'hbreak *{SYM["osKernelInitialize"]:#x}','continue','delete']
    group('是一拍')
    o += ['monitor reset','detach','quit']
    return '\n'.join(o)+'\n'
SYM={}
for l in subprocess.run([BIN+'nm.exe',ELF],capture_output=True,text=True).stdout.splitlines():
    p=l.split()
    if len(p)==3: SYM[p[2]]=int(p[0],16)&~1
IDS={g:{lab:f's{i}' for i,(a,lab) in enumerate(v)} for g,v in G.items()}
open('build/trace.gdb','w',encoding='utf-8').write(script().replace('@@連線','@@G1').replace('@@傳送','@@G2').replace('@@取樣','@@G3').replace('@@運算','@@G4').replace('@@指令','@@G5').replace('@@重開','@@RESET').replace('@@是一拍','@@G6'))
print('script ok', {k:hex(SYM[k]) for k in ('osKernelInitialize','capture_window','post_train_status')})

if len(sys.argv) > 1 and sys.argv[1] == 'run':
    import asyncio, aiohttp
    async def one():                       # COM5 被遊戲開著，所以請遊戲代送一個只讀的查詢 t
        async with aiohttp.ClientSession() as h:
            async with h.ws_connect('ws://localhost:8765/ws') as ws: await ws.send_str('0|t'); await asyncio.sleep(0.05)
    def ask_t():
        try: asyncio.run(one())
        except Exception as e: print('ask', type(e).__name__)
    SN=['-i',sys.argv[2]] if len(sys.argv)>2 else []; CP=CLT+'/STM32CubeProgrammer/bin'
    for f in ('build/go','trace.txt'):
        if os.path.exists(f): os.remove(f)
    srv = subprocess.Popen([CLT+'/STLink-gdb-server/bin/ST-LINK_gdbserver.exe','-d','-k','-p','61299',*SN,'-cp',CP], stdout=open('build/server.log','w'), stderr=subprocess.STDOUT)
    for _ in range(20):
        time.sleep(0.4)
        if re.search('Waiting for|rror', open('build/server.log',errors='ignore').read()): break
    gdb = subprocess.Popen([BIN+'gdb.exe','-batch','-x','build/trace.gdb'], stdout=open('trace.txt','w'), stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    port = None; t0 = time.time()
    try:
        while gdb.poll() is None and time.time()-t0 < 40 and srv.poll() is None:
            if os.path.exists('build/go'):
                ask_t()
            time.sleep(0.35)
    finally:
        done = gdb.poll()
        for p in (gdb, srv):
            if p.poll() is None: p.kill()
        print('gdb', done, 'seconds', round(time.time()-t0,1))
