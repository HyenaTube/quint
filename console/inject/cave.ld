SECTIONS {
    . = 0x0;
    .ctx : {
        *(.ctx)
    }
    . = ALIGN(64);
    .text : {
        *(.text*)
    }
    . = ALIGN(16);
    .rodata : {
        *(.rodata*)
    }
    . = ALIGN(16);
    .data : {
        *(.data*)
        *(.bss*)
    }
    . = ALIGN(4096);
    .voice : {
        *(.voice)
    }
    /DISCARD/ : {
        *(.comment*)
        *(.eh_frame*)
        *(.note*)
    }
}
