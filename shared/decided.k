"""決定。AEL の Decision に、誰が決めたかを足したもの。.ael/ext/decided.k に置く。"""
import ael

schema Decided[slug: str](ael.Decision):
    id = slug
    by: "人" | "AI"
    words?: str # 本人の言葉をそのまま。by が "人" の時は必ず書く。

    check:
        words and len(words) > 0 if by == "人", "人の決定には本人の言葉（words）が要る。無ければ AI の決定にする"
        not words if by == "AI", "AI の決定に words は書かない"
