# 流程圖驗證：每一格對三次——原始碼的先後、機器碼的呼叫先後、板子上實際跑的先後
import re, subprocess
from paths import *
def body(path, sig):
    s=open(P+path,encoding='utf-8').read().replace('\r\n','\n'); i=s.index(sig); return s[:i].count('\n')+1, s[i:s.index('\n}',i)]
def src(name, path, sig, words, start=None):
    line0,b=body(path,sig); pos=b.index(start) if start else 0; out=[]
    for w in words:
        q=b.find(w,pos)
        if q<0: print('  ✗',name,w); return False
        out.append(f'{w.split("(")[0]}:{line0+b[:q].count(chr(10))}'); pos=q+1
    print('  ✓ 原始碼',name,' → '.join(out)); return True
ok=[]
print('一、原始碼的先後')
ok+=[src('中斷','firmware/Src/stm32l4xx_it.c','void EXTI15_10_IRQHandler',['g_drdy_t_us = micros()','osSemaphoreRelease(sem_drdy)'])]
ok+=[src('sensor','firmware/Src/app_sensor.c','void sensor_thread',['osSemaphoreAcquire(sem_drdy, DRDY','imu_read_raw(','osMessageQueuePut(q_samples'],'for (;;)')]
ok+=[src('讀取','firmware/Src/imu.c','static int read_sleeping',['HAL_I2C_Mem_Read_IT(','osSemaphoreAcquire(sem_i2c, READ'])]
ok+=[src('dsp','firmware/Src/app_dsp.c','void dsp_thread',['osMessageQueueGet(q_samples','filter_process(','gesture_command(cmd','ahrs_update(','swing_update(','if (sw & SWING_EVENT)','gesture_on_swing(','app_post(&m)'],'for (;;)')]
ok+=[src('辨識','firmware/Src/app_dsp.c','static uint32_t gesture_on_swing',['dtw_classify(','app_post('])]
ok+=[src('comm','firmware/Src/app_comm.c','void comm_thread',['uart_getc()','app_command(','osThreadFlagsWait('],'for (;;)')]
ok+=[src('wifi 傳送','firmware/Src/app_wifi.c','static enum link_result stream',['osMessageQueueGet(samples, &m, NULL, 1000)','app_format_msg(','memcpy(packet+n+length, previous','send_frame('])]
ok+=[src('wifi 連線','firmware/Src/app_wifi.c','static enum link_result run_link',['join(&net','open_socket(&net','find_pc(&net','stream(&net'])]
ok+=[src('wifi 開機','firmware/Src/app_wifi.c','static void wifi_worker',['store_wifi_load(&known)','choose(from','run_link('])]
print('二、機器碼的呼叫先後（firmware/build-wifi/racket.elf）')
def calls(f):
    t=subprocess.run([BIN+'objdump.exe','-d','--no-show-raw-insn','--disassemble='+f,P+'firmware/build-wifi/racket.elf'],capture_output=True,text=True).stdout
    return re.findall(r'\bb(?:l|\.w|\.n)?\s+[0-9a-f]+ <([\w.]+)>',t)
def elf(f, words):
    c=calls(f); i=0; 
    for w in words:
        try: i=c.index(w,i)+1
        except ValueError: print('  ✗',f,w); return False
    print('  ✓ 機器碼',f,' → '.join(words)); return True
ok+=[elf('sensor_thread',['osSemaphoreAcquire','imu_read_raw']), elf('imu_read_raw',['HAL_I2C_Mem_Read_IT','osSemaphoreAcquire']), elf('HAL_I2C_MemRxCpltCallback',['osSemaphoreRelease']),
     elf('dsp_thread',['osMessageQueueGet','filter_process','osMessageQueueGet','ahrs_update','swing_update','gesture_on_swing','app_post']), elf('gesture_on_swing',['dtw_classify','app_post']),
     elf('comm_thread',['uart_getc','app_command','osThreadFlagsWait']), elf('wifi_worker',['store_wifi_load','say_hello','heard_hello','osMessageQueueGet','app_format_msg','memcpy','send_frame'])]
print('三、板子上實際跑的先後（COM5，硬體中斷點）')
T=open('trace.txt').read()
def seq(g): 
    m=re.search(r'@@'+g+r'\n(.*?)(?=@@|\Z)',T,re.S); return re.findall(r'^\d+ (s\d)',m[1],re.M)
def order(name, g, cyc, drop=()):
    s=[x for x in seq(g) if x not in drop]; n=bad=0
    for a,b in zip(s,s[1:]):
        n+=1; bad+= (a,b) not in cyc
    print(f'  {"✓" if not bad else "✗"} 實際執行 {name}：{n} 次前後關係，{bad} 次不符'); return not bad
ok+=[order('sensor → dsp','G3',{('s0','s2'),('s2','s3'),('s2','s5'),('s5','s3'),('s3','s4'),('s4','s0'),('s3','s0')},('s1',))]
ok+=[order('dsp 每一筆','G4',{('s0','s1'),('s1','s2'),('s2','s3'),('s3','s4'),('s4','s0'),('s4','s5'),('s5','s0')})]
ok+=[order('電腦來的指令','G5',{('s0','s0'),('s0','s1'),('s1','s2'),('s2','s3'),('s3','s0'),('s0','s4'),('s4','s5'),('s5','s0')})]
ok+=[order('是一拍','G6',{('s0','s1'),('s1','s2'),('s2','s3'),('s3','s4'),('s4','s4'),('s4','s5'),('s5','s0')})]
print('全部符合' if all(ok) else '有不符', f'{sum(map(bool,ok))}/{len(ok)}')
