/* Isolated F28P65x RAM acceptance image. Only CPU1 runs during the test. */
#ifdef FIXTURE_CPU2
volatile unsigned int fixturePeer;
int main(void)
{
    for (;;) { fixturePeer = 2U; }
}
#else
volatile unsigned int fixtureA[4], fixtureB[4];
volatile unsigned int fixtureNext, fixtureTrigger, fixtureReady;

#pragma FUNC_CANNOT_INLINE(fixtureStop)
void fixtureStop(void)
{
    for (;;) { __asm(" NOP"); }
}

int main(void)
{
    unsigned int i;
    fixtureNext = 0U;
    fixtureReady = 0U;
    fixtureTrigger = 0U;
    for (i = 0U; i < 6U; ++i) {
        fixtureA[fixtureNext] = i;
        fixtureB[fixtureNext] = 100U + i;
        fixtureNext = (fixtureNext + 1U) & 3U;
    }
    fixtureReady = 0x5A3CU;
    fixtureStop();
    return 0;
}
#endif
