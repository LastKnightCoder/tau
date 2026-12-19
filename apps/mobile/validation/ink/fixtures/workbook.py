"""重建随包的两页合成练习纸。坐标框故意不以 MediaBox 原点开始。"""

from pathlib import Path
from io import BytesIO
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.colors import HexColor
from pypdf import PdfReader, PdfWriter
from pypdf.generic import RectangleObject

PAPER = "#FFFEFA"
INK = "#312F2B"
MUTED = "#716A61"
RED = "#B64E2A"
TEAL = "#21695F"
RULE = "#E0DACE"

content = BytesIO()
page = Canvas(content, pagesize=(1008, 548), pageCompression=1, invariant=1)


def label(x, y, text, size=16, color=INK, font="Helvetica", tracking=0):
    block = page.beginText(x, y)
    block.setFont(font, size)
    block.setCharSpace(tracking)
    block.setFillColor(HexColor(color))
    block.textOut(text)
    page.drawText(block)


def line(x, y, u, v, color=RULE, thickness=1):
    page.setStrokeColor(HexColor(color))
    page.setLineWidth(thickness)
    page.line(x,y,u,v)


def dot(x, y, r, color):
    page.setFillColor(HexColor(color))
    page.circle(x,y,r,stroke=0,fill=1)


def begin(number, topic, title):
    page.saveState()
    page.setFillColor(HexColor("#E02263"))
    page.rect(0,0,1008,548,stroke=0,fill=1)
    page.translate(24,24)
    page.setFillColor(HexColor(PAPER))
    page.rect(0,0,960,500,stroke=0,fill=1)
    for x in (24,936):
        for y in (24,476):
            dot(x,y,6,TEAL if number==1 else RED)
            dot(x,y,2,PAPER)
    label(56,446,"MATHEMATICS",12,RED,"Helvetica-Bold",1.7)
    label(222,446,topic,12,MUTED,"Helvetica-Bold",1.4)
    label(814,446,f"0{number}   /   02",13,MUTED,"Helvetica-Bold",1.5)
    line(56,425,904,425)
    label(56,364,title,37,INK,"Times-Bold")
    line(492,71,492,386)
    label(56,209,"WORKING",11,MUTED,"Helvetica-Bold",1.6)
    for row in (163,117,71):
        line(56,row,451,row)


def end():
    page.restoreState()
    page.showPage()


def calculus():
    begin(1,"CALCULUS","Tangent to a curve")
    label(58,318,"Find the slope of the curve at the point P.",18)
    label(58,290,"Write the equation of the tangent line.",18)
    label(58,245,"f (x) = x",27,TEAL,"Times-Italic")
    label(146,259,"2",16,TEAL,"Times-Roman")
    label(163,245,"/ 4 + 1",27,TEAL,"Times-Italic")
    ox,oy,k = 674,117,47
    for i in range(-2,5):
        line(ox+k*i,oy-k,ox+k*i,oy+k*5,RULE,0.65)
    for j in range(-1,6):
        line(ox-2*k,oy+j*k,ox+4*k,oy+j*k,RULE,0.65)
    line(ox-2.4*k,oy,ox+4.35*k,oy,MUTED,1.5)
    line(ox,oy-k,ox,oy+5.45*k,MUTED,1.5)
    label(885,111,"x",18,MUTED,"Times-Italic")
    label(668,383,"y",18,MUTED,"Times-Italic")
    for i in (-2,0,2,4):
        label(ox+i*k-8,oy-20,str(i),13,MUTED)
    for j in (2,4):
        label(ox-18,oy+j*k-5,str(j),13,MUTED)
    path=page.beginPath()
    for n in range(181):
        x=-2+n/30
        xy=ox+x*k,oy+(1+x*x/4)*k
        (path.lineTo if n else path.moveTo)(*xy)
    page.setStrokeColor(HexColor(TEAL))
    page.setLineWidth(3)
    page.drawPath(path)
    dot(ox+2*k,oy+2*k,6,RED)
    label(785,210,"P (2, 2)",17,RED,"Times-BoldItalic")
    end()


def geometry():
    begin(2,"GEOMETRY","Similar triangles")
    label(58,318,"The triangles are similar. Find the length",18)
    label(58,290,"of side x and the ratio of their areas.",18)
    label(58,246,"AB = 3       AC = 4       DE = 6",22,TEAL,"Times-Italic")
    for x,y,k,names,color in ((550,277,23,"ABC",RED),(670,94,48,"DEF",TEAL)):
        for a,b,c,d in ((0,0,0,3),(0,3,4,0),(4,0,0,0)):
            line(x+a*k,y+b*k,x+c*k,y+d*k,color,2.5)
        line(x+10,y,x+10,y+10,color)
        line(x,y+10,x+10,y+10,color)
        for xx,yy,name in ((x-13,y-18,names[0]),(x-8,y+3*k+10,names[1]),(x+4*k+7,y-4,names[2])):
            label(xx,yy,name,17,color,"Times-BoldItalic")
    label(762,71,"x",23,RED,"Times-Italic")
    end()


calculus()
geometry()
page.save()
writer=PdfWriter()
writer.add_metadata({"/Title":"Ink Lab - Mathematics", "/Author":"Tau Ink Lab"})
for item in PdfReader(BytesIO(content.getvalue())).pages:
    item.cropbox=RectangleObject((24,24,984,524))
    writer.add_page(item)
writer.write(Path(__file__).with_name("worksheet.pdf"))
