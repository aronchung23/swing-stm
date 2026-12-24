# 用模擬器跑「同一份機器碼」，數每一種指令執行幾次。只看指令，不看時間；時間以板子為準。需要 pip install unicorn
import struct, re, subprocess, collections, json
from paths import *
from unicorn import *; from unicorn.arm_const import *
B=BIN; FW=ELF
def segs(p):
    d=open(p,'rb').read(); ph,=struct.unpack_from('<I',d,28); n,=struct.unpack_from('<H',d,44)
    for i in range(n):
        t,off,va,pa,fs,ms,fl,al=struct.unpack_from('<8I',d,ph+32*i)
        if t==1 and fs: yield pa,d[off:off+fs]
def syms(p):
    r=[]
    for l in subprocess.check_output([B+'nm.exe','-S','--defined-only',p],text=True).splitlines():
        q=l.split()
        if len(q)==4 and q[2] in 'tTwW': r.append((int(q[0],16)&~1,int(q[1],16),q[3]))
    return r
def dis(p):
    m={}
    for l in subprocess.check_output([B+'objdump.exe','-d','--no-show-raw-insn',p],text=True).splitlines():
        q=re.match(r'\s*([0-9a-f]+):\s+(\S+)\s*(.*)',l)
        if q: m[int(q[1],16)]=(q[2],q[3].split(';')[0].strip())
    return m
mu=Uc(UC_ARCH_ARM,UC_MODE_THUMB|UC_MODE_MCLASS); mu.ctl_set_cpu_model(UC_CPU_ARM_CORTEX_M4)
mu.mem_map(0x08000000,0x100000); mu.mem_map(0x20000000,0x18000); mu.mem_map(0x10000000,0x8000); mu.mem_map(0xE0000000,0x100000)
for pa,b in segs(FW): mu.mem_write(pa,b)
mu.mem_write(0x10000000,open('build/bench.bin','rb').read())
mu.mem_write(0xE000ED88,struct.pack('<I',0xF<<20)); mu.reg_write(UC_ARM_REG_FPEXC,1<<30)
mu.reg_write(UC_ARM_REG_MSP,0x20012000); mu.reg_write(UC_ARM_REG_SP,0x20012000)
asm={**dis(FW),**dis('build/bench.elf')}; S1=syms(FW); S2=syms('build/bench.elf')
want={}
for a,n,s in S1:
    if s in('filter_process','arm_fir_q15','arm_fir_f32','dtw_distance','dtw_distance_f32','dtw_distance_ff'): want[a]=('fw '+s,a,a+n)
for a,n,s in S2:
    if s.startswith(('v_','it_dtw_distance','jp_dtw_distance','dtw_simd','vabs_','un_arm')): want[a]=(s,a,a+n)
def owner(pc):
    for a,(s,lo,hi) in want.items():
        if lo<=pc<hi: return s
stat=collections.OrderedDict(); cur=None; last=None
own={}
def hook(uc,addr,size,_):
    global last
    s=own.get(addr,0)
    if s==0: s=own[addr]=owner(addr)
    if last and s==last[0]:
        c=stat[s]
        if addr!=last[1]: c['jump' if last[2] else 'skip']+=1
    op0=asm.get(addr,('?',''))
    isb=bool(re.match(r'(b|bl|bx|blx|b(eq|ne|cs|cc|mi|pl|hi|ls|ge|lt|gt|le|hs|lo)|cbz|cbnz|tbb|tbh)(\.|$)',op0[0])) or 'pc' in op0[1].split(',')[0] or ('pop' in op0[0] and 'pc' in op0[1]) or (op0[0].startswith('ldmia') and 'pc' in op0[1])
    last=(s,addr+size,isb) if s else None
    if not s: return
    c=stat.setdefault(s,collections.Counter())
    if addr in want: c['call']+=1
    op,arg=asm.get(addr,('?','')); c['n']+=1
    b=op.split('.')[0] or 'data'
    if b in('vmrs',): c['vmrs']+=1
    elif b.startswith('vcmp'): c['vcmp']+=1
    elif b[0]=='v' : c['fp']+=1
    if b.startswith(('ldr','vldr','vldm','pop')): c['load']+=1
    if b.startswith(('str','vstr','vstm','push')): c['store']+=1
    if b[0]=='i' and b.strip('te')=='i': c['it']+=1
    if re.match(r'b(eq|ne|cs|cc|mi|pl|hi|ls|ge|lt|gt|le|hs|lo)?$',b) or b in('cbz','cbnz'): c['branch_insn']+=1
    if b.startswith(('smlad','usada8')): c['simd']+=1
mu.hook_add(UC_HOOK_CODE,hook)
def intr(uc,no,_): uc.emu_stop()
mu.hook_add(UC_HOOK_INTR,intr)
try: mu.emu_start(0x10000001,0,timeout=50*1000000)
except UcError as e: print('stop',e,hex(mu.reg_read(UC_ARM_REG_PC)))
raw=bytes(mu.mem_read(0x20016000,16+32*48)); magic,n,base,_=struct.unpack_from('<4I',raw)
print(hex(magic),n)
for i in range(n):
    nm,f,b,l,r=struct.unpack_from('<16s4I',raw,16+32*i); print(nm.split(b'\0')[0].decode().ljust(16),hex(r),r)
print('%-24s %6s %8s %8s %8s %7s %6s %6s %6s %6s %6s %5s %5s %5s'%('per call','calls','insn','taken','skip','branch','load','store','fp','vcmp','vmrs','it','simd',''))
for s,c in stat.items():
    k=c['call'] or 1; print('%-24s %6d'%(s,k),*('%8.1f'%(c[x]/k) for x in('n','jump','skip','branch_insn','load','store','fp','vcmp','vmrs','it','simd')))
json.dump({s:dict(c) for s,c in stat.items()},open('build/count.json','w'))
