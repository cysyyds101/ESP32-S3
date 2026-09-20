"""Print the COM port an ESP board is attached to, or "NONE".

Used by flash.bat so the user does not have to guess whether the board came up
as COM3, COM4, COM7...  Scoring:

  100  USB VID is Espressif (303a) -> native USB-Serial-JTAG / USB-OTG
   90  CH340 (1a86) / CP210x (10c4) / FTDI (0403) -> classic USB-UART bridge
   50  description mentions USB / Serial / JTAG / CP210 / CH340
    0  everything else (in particular ACPI\\PNP0501 = mainboard COM1/COM2)

Exit code is 0 when a candidate is found, 1 when not -- so a .bat can branch on it.
"""

import sys

try:
    from serial.tools import list_ports
except ImportError:
    print("NONE")
    sys.exit(1)

# (score, human name) keyed by USB vendor id
VENDORS = {
    0x303A: (100, "Espressif"),
    0x1A86: (90, "CH340/CH341"),
    0x10C4: (90, "CP210x"),
    0x0403: (90, "FTDI"),
    0x067B: (90, "Prolific"),
}

KEYWORDS = ("USB", "JTAG", "SERIAL", "CP210", "CH340", "FTDI", "UART")


def score(port) -> int:
    hwid = (port.hwid or "").upper()
    desc = (port.description or "").upper()

    # mainboard 16550 ports -- never the board
    if "PNP0501" in hwid:
        return -1

    vid = getattr(port, "vid", None)
    if vid is not None and vid in VENDORS:
        return VENDORS[vid][0]

    best = 0
    for kw in KEYWORDS:
        if kw in desc or kw in hwid:
            best = 50
            break
    return best


def main() -> None:
    ports = list(list_ports.comports())
    scored = sorted(((score(p), p) for p in ports), key=lambda t: (-t[0], t[1].device))
    scored = [(s, p) for s, p in scored if s > 0]

    if not scored:
        print("NONE")
        print(
            "\n".join(f"  {p.device}  {p.description}" for p in ports) or "  (no COM ports at all)",
            file=sys.stderr,
        )
        sys.exit(1)

    if len(scored) > 1:
        print("# multiple candidates, using the first:", file=sys.stderr)
        for s, p in scored:
            print(f"#   {p.device}  {p.description}", file=sys.stderr)

    s, p = scored[0]
    print(f"# {p.device}  {p.description}  [{p.hwid}]  score={s}", file=sys.stderr)
    print(p.device)


if __name__ == "__main__":
    main()
