/* F28P65x M0/M1 are local to each C28x. Leave the boot ROM scratch area free. */
MEMORY {
    RAMM0 : origin = 0x0001B1, length = 0x024F
    RAMM1 : origin = 0x000400, length = 0x0400
}
SECTIONS {
    .text    : > RAMM1
    .cinit   : > RAMM1
    .const   : > RAMM1
    .stack   : > RAMM0
    .bss     : > RAMM0
    .data    : > RAMM0
    .init_array : > RAMM1
    .reset   : TYPE = DSECT
}
