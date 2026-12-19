"""隔离场景下比较卡片内外的墨色变化。需要 Pillow，只扫描指定区域，不做全屏快照匹配。"""

import argparse
import json

from PIL import Image

from devices import Device, OS_TARGETS
from trial import run


def measure(target):
    device=Device(target)
    steps={}
    for step in ("blank","hold","commit","open"):
        result,folder=run(device,"cover",step=step)
        if step=="hold" and not result["metrics"]["active"]:
            raise RuntimeError("未捕捉到原生预览")
        if step=="commit" and (result["metrics"]["pending"] or result["saved"]!=1):
            raise RuntimeError("合成后未完成撤帧")
        image=Image.open(folder/"evidence.png").convert("RGB")
        bounds=result["bounds"]
        cells=[]
        # 宽屏两侧会留白，按已知合成线的内容坐标取点。
        scale=min(bounds["width"]/960,bounds["height"]/500)
        for logical_x in (155,480,805):
            dx=image.width/result["width"]
            dy=image.height/result["height"]
            x=round(dx*(bounds["left"]+bounds["width"]/2+(logical_x-480)*scale))
            y=round(dy*(bounds["top"]+.5*bounds["height"]))
            cells.append([image.getpixel((x+i,y+j)) for i in range(-4,5) for j in range(-1,2)])
        steps[step]=(cells,folder)
    def contrast(a,b):
        return round(sum(max(abs(u-v) for u,v in zip(left,right))
                         for left,right in zip(a,b))/len(a),2)
    compared={key:[contrast(a,b) for a,b in zip(steps["blank"][0],steps[key][0])]
              for key in ("hold","commit","open")}
    print(target,compared,flush=True)
    (steps["commit"][1]/"layers.json").write_text(json.dumps(
        {"contrast":compared,"runs":{k:v[1].name for k,v in steps.items()}},indent=2))
    for key in ("hold","commit"):
        left,inside,right=compared[key]
        if min(left,right)<50 or inside>20:
            raise RuntimeError("前景卡片有穿透或外部笔迹缺失 "+key)
    if contrast(steps["open"][0][1],steps["open"][0][0])>20:
        raise RuntimeError("收起卡片后中心线断开")


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("target",choices=OS_TARGETS)
    measure(parser.parse_args().target)
