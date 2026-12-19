"""带独立页码校验格的百页练习本。只用于离线压力回放。"""

from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.pdfgen.canvas import Canvas

path = Path(__file__).with_name("practice.pdf")
book = Canvas(str(path), pagesize=(960, 500), pageCompression=1, invariant=1)
book.setTitle("Ink Lab - Practice")
book.setAuthor("Tau Ink Lab")
book.beginForm("ruled", 0, 0, 960, 500)
book.setFillColor(HexColor("#FFFEFA"))
book.rect(0, 0, 960, 500, fill=1, stroke=0)
book.setFillColor(HexColor("#275F52"))
book.setFont("Helvetica-Bold", 15)
book.drawString(28, 467, "MATHEMATICS    /    PRACTICE")
book.setStrokeColor(HexColor("#D1DCD8"))
book.setLineWidth(0.7)
for i in range(25):
    book.line(28, 434 - 17 * i, 932, 434 - 17 * i)
book.endForm()

for n in range(1, 101):
    book.doForm("ruled")
    book.setFont("Times-Bold", 19)
    book.setFillColor(HexColor("#3C3530"))
    book.drawRightString(932, 466, f"{n:03}   /   100")
    for j in range(7):
        book.setFillColor(HexColor("#275F52" if (n >> j) & 1 else "#E3E9E3"))
        book.rect(685 + 16 * j, 468, 10, 10, fill=1, stroke=0)
    book.showPage()
book.save()
