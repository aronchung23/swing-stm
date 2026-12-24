# 把指令分成四類：乘加、搬資料、數圈與跳躍、其他（投影片第 8 頁的長條）
src=open('count.py',encoding='utf-8').read().split("mu.hook_add(UC_HOOK_CODE,hook)")[0]
exec(src)
import collections
H=collections.defaultdict(collections.Counter); C=collections.Counter(); J=collections.Counter()
own2={}; prev=[None]
grp={'v_lib_q15':'lib_q15','fw arm_fir_q15':'lib_q15','v_direct':'direct','fw filter_process':'sym(fw)','v_ring':'ring','v_simd':'simd','v_symf':'symf','v_ringf':'ringf','fw arm_fir_f32':'lib_f32','v_lib_f32':'lib_f32','fw dtw_distance':'dtw int','fw dtw_distance_f32':'dtw f32','fw dtw_distance_ff':'dtw ff','vabs_dtw_f':'vabs f','vabs_dtw_i8':'vabs i8','dtw_simd':'dtw simd','jp_dtw_distance':'int jump','jp_dtw_distance_f32':'f32 jump'}
want2=dict(want)
def hook2(uc,a,size,_):
    o=own2.get(a,0)
    if o==0: o=own2[a]=grp.get(owner(a) or '')
    if a in want2 and want2[a][0] in grp: C[want2[a][0]]+=1
    if o=='lib_q15' and C['fw dtw_distance']: o=None
    p=prev[0]
    if p and a!=p[1] and p[2] and (p[0] or o): J[p[0] or o]+=1          # 任何一次真的跳走（含呼叫與返回）
    op=asm.get(a,('?',''))
    isb=bool(re.match(r'(b|bl|bx|blx|b(eq|ne|cs|cc|mi|pl|hi|ls|ge|lt|gt|le|hs|lo)|cbz|cbnz)(\.|$)',op[0])) or ('pop' in op[0] or op[0].startswith('ldmia')) and 'pc' in op[1]
    prev[0]=(o,a+size,isb)
    if o: H[o][re.sub(r'\.(w|n)$','',op[0])]+=1
mu.hook_add(UC_HOOK_CODE,hook2); mu.hook_add(UC_HOOK_INTR,lambda uc,n,_:uc.emu_stop())
mu.emu_start(0x10000001,0,timeout=50*1000000)
div={'lib_q15':240,'lib_f32':240,'direct':240,'sym(fw)':240,'ring':240,'simd':240,'symf':240,'ringf':240}
MAC=re.compile(r'(mul|mla|smla|smul|smuad|vfma|vmul|vmla)'); MOVE=re.compile(r'(ldr|str|vldr|vstr|vldm|vstm|push|pop|stmdb|ldmia|bfi|uxth|sxth|pkh|mov|vmov|strd|ldrd)'); CTL=re.compile(r'(b(eq|ne|cs|cc|mi|pl|hi|ls|ge|lt|gt|le|hs|lo)?$|bl$|bx$|blx$|cbz|cbnz|cmp$|it)')
for g,h in H.items():
    d=div.get(g,12*472)
    extra=0
    n=sum(h.values())/d
    if g=='lib_q15':     # 批次量測那 18 次也算進來了，另外扣掉
        pass
    mac=sum(v for k,v in h.items() if MAC.match(k))/d; mv=sum(v for k,v in h.items() if MOVE.match(k) and not MAC.match(k))/d; ct=sum(v for k,v in h.items() if CTL.match(k))/d
    print(f'{g:10s} insn {n:6.1f}  乘加 {mac:5.1f}  搬資料 {mv:5.1f}  控制 {ct:5.1f}  其他 {n-mac-mv-ct:5.1f}  跳走 {J[g]/d:5.2f} | '+' '.join(f'{k}:{v/d:.1f}' for k,v in h.most_common(14)))
