MEMORY { CODE (rx) : ORIGIN = 0x10000000, LENGTH = 32K  DATA (rw) : ORIGIN = 0x20012000, LENGTH = 16K }
ENTRY(entry)
SECTIONS {
  .text : { KEEP(*(.entry)) *(.text*) *(.rodata*) } > CODE
  .bss (NOLOAD) : { _bss0 = .; *(.bss*) *(COMMON) *(.data*) . = ALIGN(4); _bss1 = .; } > DATA
  /DISCARD/ : { *(.ARM.*) *(.comment) }
}
