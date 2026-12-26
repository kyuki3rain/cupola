"""シナリオ。人が触って合意した場面を、前提、もし、ならばで書く。流さない。.ael/ext/scenario.k に置く。

Constraint を継ぐのは、決まり（Requirement と Invariant）の一覧に混ざらないようにするため。
"""
import ael
import ael.ref

schema Scenario[slug: str](ael.Constraint):
    id = slug
    subtype = "scenario"
    category = "policy"
    given?: [str] # 前提
    when_?: [str] # もし（when は AEL が別の意味で使う）
    then: [str] # ならば
    keeps?: [ael.Ref] # 守る決まり。組み込む時に書く
    only?: [ael.Ref] # 決まりを使う場所のうち、一部だけに当てはまる時の、その場所
    deep: bool = False # AI が足して、人が触っていないもの
    statement = title
    scope = keeps if keeps else [ref.constraint(slug)]

    check:
        len(then) > 0, "ならば（then）が一つは要る"
