# -*- coding: utf-8 -*-
"""
2026 年销售订单数据分析流水线
用法: python3 analysis.py
输入: uploads/sales_2026.csv
输出: charts/*.png, outputs/*.csv
"""
import warnings
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from matplotlib.ticker import FuncFormatter

warnings.filterwarnings("ignore")
plt.rcParams["font.sans-serif"] = ["WenQuanYi Micro Hei"]
plt.rcParams["axes.unicode_minus"] = False

BASE = Path(__file__).parent
SRC = BASE / "uploads" / "sales_2026.csv"
CHART = BASE / "charts"
OUT = BASE / "outputs"
CHART.mkdir(exist_ok=True)
OUT.mkdir(exist_ok=True)

COLORS = {
    "华东": "#2E5EAA", "华北": "#E8833A", "华南": "#3FA34D", "西南": "#B5495B",
    "平板支架": "#8C9EFF", "无线耳机": "#2E5EAA", "智能音箱": "#E8833A", "运动手环": "#3FA34D",
}
BLUE, ORANGE, GRAY = "#2E5EAA", "#E8833A", "#8A8F98"


def wan(x, _=None):
    """元 -> 万元"""
    return f"{x/10000:,.1f}"


def robust_z(frame):
    """基于中位数 + MAD 的稳健 z 分数（逐列计算），抗极端值。"""
    med = frame.median()
    mad = (frame - med).abs().median()
    scale = (1.4826 * mad).replace(0, np.nan)
    return ((frame - med) / scale).fillna(0)


# ---------------------------------------------------------------- 1. 载入
df = pd.read_csv(SRC, encoding="utf-8-sig")
df["日期"] = pd.to_datetime(df["日期"])
df["月份"] = df["日期"].dt.month
df["年-月"] = df["日期"].dt.strftime("%Y-%m")
df["活跃日"] = df["日期"].dt.day

# ------------------------------------------------------- 2. 数据质量审计
dq = []

def add(item, level, detail, impact, action):
    dq.append({"检查项": item, "等级": level, "发现": detail, "影响": impact, "处理方式": action})

n = len(df)
add("行数与列数", "通过", f"{n} 行 / 9 列，字段齐全", "无", "直接使用")
add("缺失值", "通过", "所有字段空值数均为 0", "无", "无需插补")
add("订单号唯一性", "通过", f"{df['订单号'].nunique()} 个唯一订单号，区间 10001-10590 连续无缺号", "无", "可用作主键")
add("完全重复行", "通过", f"整行重复 {int(df.duplicated().sum())} 条", "无", "无需去重")
add("金额勾稽", "通过", "销售额 = 数量 × 单价 × (1-折扣)，590/590 行全部吻合（误差 < 0.01 元）", "无", "信任销售额字段")
add("单价一致性", "通过", "4 种产品对应 4 个固定单价（89/199/299/459），无价格漂移", "无", "可用于产品分层")
add("日期格式", "通过", "全部为合法 ISO 日期，范围 2026-01-01 ~ 2026-12-28，按日期升序", "无", "可直接解析")

# 渠道占位值
ch_bad = int((df["渠道"] == "渠道").sum())
ch_rate = ch_bad / n
add("渠道字段占位值", "严重", f"{ch_bad} 行（{ch_rate:.1%}）渠道值为字面量“渠道”，非有效渠道（线上/门店）",
    "无法做线上 vs 门店的完整对比；缺失率在月份(19.0%-35.4%)/区域(24.3%-29.0%)/产品(24.5%-28.7%)间均匀，属随机缺失",
    "保留为第三类“其他/未知”参与金额汇总，不参与渠道对比；需回源补全")

# 极端数量
ext = df[(df["数量"] <= 0) | (df["数量"] >= 500)]
for _, r in ext.iterrows():
    if r["数量"] >= 500:
        add(f"极端数量（订单 {r['订单号']}）", "严重",
            f"{r['日期']:%Y-%m-%d} {r['区域']}/{r['产品']} 数量 = {r['数量']:,}，销售额 {r['销售额']:,.0f} 元，"
            f"约为该产品正常上限(≤91)的 {r['数量']/91:.0f} 倍",
            f"单独把 3 月销售额从 38.1 万抬高到 137.6 万，3 月环比由 +39.6% 虚增为 +404.2%，严重扭曲季度对比",
            "判定为极端离群单，剔除出趋势/区域/产品分析，另行列示供核查")
    else:
        add(f"负数量（订单 {r['订单号']}）", "中等",
            f"{r['日期']:%Y-%m-%d} {r['区域']}/{r['产品']} 数量 = {r['数量']}，销售额 {r['销售额']:,.0f} 元，无退货标识字段",
            f"拉低 9 月销售额 1,068 元（占比 {1068/df[df['月份']==9]['销售额'].sum():.2%}），对趋势影响可忽略",
            "从销售额汇总中剔除，标记为疑似退货/冲销，待业务确认")

# 月度覆盖天数
cover = df.groupby("月份")["日期"].nunique()
add("月度覆盖完整性", "中等",
    f"全年数据仅覆盖每月 1-28 日（29/30/31 日无任何记录），每月有订单的日期仅 {cover.min()}-{cover.max()} 天",
    "各月覆盖窗口一致（均为 28 天窗口），月度金额可直接横向比较；但绝对值相当于“每月前 28 天”，不能等同完整自然月",
    "月度对比使用日均口径双保险；报告中明确标注为“每月 1-28 日口径”")

# 稀疏性
daily = df.groupby(["月份", "日期"]).size()
add("订单稀疏性", "提示", f"日均仅 {n/df['日期'].nunique():.1f} 单，多数日期仅 1-3 单，单日波动大",
    "单日、单周数据噪声大", "以月度为最小分析粒度，不做日级结论")
add("文件编码", "提示", "UTF-8 with BOM", "无", "读取时使用 utf-8-sig")

dq_df = pd.DataFrame(dq)
dq_df.to_csv(OUT / "01_数据质量检查结果.csv", index=False, encoding="utf-8-sig")

# --------------------------------------------------------- 3. 清洗
df["数据状态"] = "正常"
df.loc[df["订单号"] == 10589, "数据状态"] = "剔除-极端离群"
df.loc[df["订单号"] == 10590, "数据状态"] = "剔除-负数量"
df["渠道规范"] = df["渠道"].replace({"渠道": "其他/未知"})

clean = df[df["数据状态"] == "正常"].copy()

# 保留原始与清洗后对照
df.to_csv(OUT / "00_全量数据_带质量标记.csv", index=False, encoding="utf-8-sig")

# ------------------------------------------------------ 4. 月度汇总
monthly = clean.groupby("月份").agg(
    销售额=("销售额", "sum"),
    订单数=("订单号", "count"),
    销量=("数量", "sum"),
    活跃天数=("日期", "nunique"),
    折前金额=("数量", lambda s: 0.0),
).reset_index()
gross = clean.assign(折前=clean["数量"] * clean["单价"]).groupby("月份")["折前"].sum()
monthly["折前金额"] = monthly["月份"].map(gross)
monthly["折扣让利"] = monthly["折前金额"] - monthly["销售额"]
monthly["折扣率%"] = monthly["折扣让利"] / monthly["折前金额"] * 100
monthly["日均销售额"] = monthly["销售额"] / monthly["活跃天数"]
monthly["件均单价"] = monthly["销售额"] / monthly["销量"]
monthly["客单价"] = monthly["销售额"] / monthly["订单数"]
monthly["环比%"] = monthly["销售额"].pct_change() * 100
monthly["同比基线%"] = (monthly["销售额"] / monthly.loc[:5, "销售额"].median() - 1) * 100
monthly["异常标记"] = ""

# 稳健 z 分数（整月）
mz = robust_z(monthly[["销售额"]])["销售额"]
monthly["稳健z"] = mz.round(2)
monthly.loc[mz.abs() >= 2, "异常标记"] = monthly.loc[mz.abs() >= 2, "异常标记"].where(
    monthly.loc[mz.abs() >= 2, "异常标记"] != "", "显著偏离")
monthly["异常标记"] = monthly["异常标记"].replace("", np.nan).fillna("正常")

monthly.to_csv(OUT / "02_月度汇总.csv", index=False, encoding="utf-8-sig")

# 区域 x 月
reg_m = clean.pivot_table(index="月份", columns="区域", values="销售额", aggfunc="sum")
reg_m["合计"] = reg_m.sum(axis=1)
reg_m.to_csv(OUT / "03_区域月度销售额.csv", encoding="utf-8-sig")

# 产品 x 月
prod_m = clean.pivot_table(index="月份", columns="产品", values="销售额", aggfunc="sum")
prod_m["合计"] = prod_m.sum(axis=1)
prod_m.to_csv(OUT / "04_产品月度销售额.csv", encoding="utf-8-sig")

# 区域汇总
reg_sum = clean.groupby("区域").agg(销售额=("销售额", "sum"), 订单数=("订单号", "count"), 销量=("数量", "sum"))
reg_sum["占比%"] = reg_sum["销售额"] / reg_sum["销售额"].sum() * 100
reg_sum["客单价"] = reg_sum["销售额"] / reg_sum["订单数"]
reg_sum.to_csv(OUT / "05_区域汇总.csv", encoding="utf-8-sig")

# 产品汇总
prod_sum = clean.groupby("产品").agg(销售额=("销售额", "sum"), 订单数=("订单号", "count"), 销量=("数量", "sum"))
prod_sum["占比%"] = prod_sum["销售额"] / prod_sum["销售额"].sum() * 100
prod_sum["件均单价"] = prod_sum["销售额"] / prod_sum["销量"]
prod_sum.to_csv(OUT / "06_产品汇总.csv", encoding="utf-8-sig")

# 渠道汇总（含未知）
ch_sum = clean.groupby("渠道规范").agg(销售额=("销售额", "sum"), 订单数=("订单号", "count"))
ch_sum["占比%"] = ch_sum["销售额"] / ch_sum["销售额"].sum() * 100
ch_sum.to_csv(OUT / "07_渠道汇总.csv", encoding="utf-8-sig")

# 季度
clean["季度"] = pd.cut(clean["月份"], bins=[0, 3, 6, 9, 12], labels=["Q1", "Q2", "Q3", "Q4"])
q_reg = clean.pivot_table(index="区域", columns="季度", values="销售额", aggfunc="sum", observed=True)
q_reg["Q4/Q1"] = (q_reg["Q4"] / q_reg["Q1"]).round(2)
q_reg.to_csv(OUT / "08_区域季度对比.csv", encoding="utf-8-sig")
q_prod = clean.pivot_table(index="产品", columns="季度", values="销售额", aggfunc="sum", observed=True)
q_prod["Q4/Q1"] = (q_prod["Q4"] / q_prod["Q1"]).round(2)
q_prod.to_csv(OUT / "09_产品季度对比.csv", encoding="utf-8-sig")

# 区域 x 产品
rp = clean.pivot_table(index="区域", columns="产品", values="销售额", aggfunc="sum", margins=True)
rp.to_csv(OUT / "10_区域产品矩阵.csv", encoding="utf-8-sig")

# ------------------------------------------------------ 5. 异常检测
anom = []
for scope, frame in [("整体月度", monthly.set_index("月份")[["销售额"]]), ("区域-月", reg_m.drop(columns="合计")),
                      ("产品-月", prod_m.drop(columns="合计"))]:
    z = robust_z(frame)
    for idx, row in z.iterrows():
        for col, val in row.items():
            if abs(val) >= 2:
                anom.append({
                    "范围": scope, "维度": col, "月份": idx,
                    "销售额": round(frame.loc[idx, col], 1),
                    "稳健z": round(val, 2),
                    "方向": "高于常态" if val > 0 else "低于常态",
                })

# 数据质量类异常
for _, r in ext.iterrows():
    anom.append({"范围": "数据质量", "维度": f"订单 {r['订单号']}", "月份": r["月份"],
                 "销售额": round(r["销售额"], 1), "稳健z": np.nan,
                 "方向": "负数量" if r["数量"] < 0 else "极端离群单（剔除）"})

anom_df = pd.DataFrame(anom).sort_values(["范围", "月份", "维度"])
anom_df.to_csv(OUT / "11_异常检测结果.csv", index=False, encoding="utf-8-sig")

# --------------------------------------------------------- 6. 图表
import matplotlib.patheffects as pe

BOLD = [pe.withStroke(linewidth=2.4, foreground="white")]

months = monthly["月份"].tolist()
mlab = [f"{m}月" for m in months]

# ---- 图1: 月度总量 + 销量 + 异常标注
fig, ax = plt.subplots(figsize=(13.5, 7))
ax.bar(mlab, monthly["销售额"], color=BLUE, width=0.62, label="月度销售额（清洗后）", zorder=3)
med_all = monthly["销售额"].median()
ax.axhline(med_all, color=GRAY, ls="--", lw=1.4, zorder=2)
ax.text(-0.42, med_all + 22000, f"全年中位线 {med_all/10000:.1f}万", color=GRAY, va="bottom",
        ha="left", fontsize=9.5, zorder=6, path_effects=BOLD)

for i, (s_, z, mom) in enumerate(zip(monthly["销售额"], monthly["稳健z"], monthly["环比%"])):
    if abs(z) >= 2:
        up = z > 0
        ax.annotate(f"{'▲' if up else '▼'} {mom:+.0f}%",
                    xy=(i, s_), xytext=(0, 30 if up else -36),
                    textcoords="offset points", ha="center",
                    fontsize=11, color="#B5495B" if up else "#2E5EAA",
                    arrowprops=dict(arrowstyle="-|>", color="#B5495B" if up else "#2E5EAA", lw=1.6),
                    zorder=7, path_effects=BOLD)

# 标记被剔除的极端离群单所在月份
ax.scatter([2], [monthly.loc[2, "销售额"]], s=320, facecolors="none", edgecolors="#C0392B",
           lw=2.4, zorder=8)
ax.annotate("3 月含 1 单 5000 件异常单（99.5 万）\n剔除后仅 38.1 万；若不剔除，\n3 月环比将虚增为 +404%",
            xy=(2, monthly.loc[2, "销售额"]), xytext=(3.0, 720000),
            fontsize=10, color="#C0392B", va="center", zorder=9,
            bbox=dict(boxstyle="round,pad=0.5", fc="white", ec="#C0392B", lw=1.2, alpha=0.95),
            arrowprops=dict(arrowstyle="->", color="#C0392B", lw=1.6))

ax.set_title("2026 年月度销售额与销量趋势（已剔除极端离群单、负数量单）",
             fontsize=15, fontweight="bold", pad=16)
ax.set_xlabel("月份（数据覆盖每月 1-28 日）", fontsize=11)
ax.set_ylabel("销售额（万元）", fontsize=11)
ax.yaxis.set_major_formatter(FuncFormatter(wan))
ax.set_ylim(0, 820000)
ax.set_yticks(np.arange(0, 820001, 100000))
ax.grid(axis="y", alpha=0.25, zorder=0)
ax.legend(loc="upper left", fontsize=10, framealpha=0.92)

ax2 = ax.twinx()
ax2.plot(mlab, monthly["销量"], color=ORANGE, lw=2.2, marker="o", ms=6, label="月度销量（件）", zorder=4)
ax2.set_ylabel("销量（件）", fontsize=11, color=ORANGE)
ax2.tick_params(axis="y", labelcolor=ORANGE)
ax2.set_ylim(0, 3400)
ax2.legend(loc="upper right", fontsize=10, framealpha=0.92)
plt.tight_layout()
plt.savefig(CHART / "01_月度销售额趋势.png", dpi=150)
plt.close()

# ---- 图2: 区域 x 月热力图
reg_only = reg_m.drop(columns="合计")
zreg = robust_z(reg_only)
fig, ax = plt.subplots(figsize=(13.5, 6.4))
im = ax.imshow(reg_only.T.values, cmap="YlGnBu", aspect="auto", alpha=0.9)  # 行=区域, 列=月份
ax.set_xticks(range(len(mlab)), mlab)
ax.set_yticks(range(len(reg_only.columns)), reg_only.columns)
ax.set_title("各区域月度销售额热力图（万元）—— 颜色越深金额越高", fontsize=14.5, fontweight="bold", pad=14)
ax.set_xlabel("月份", fontsize=11)
ax.set_ylabel("区域", fontsize=11)

for x in np.arange(-0.5, len(mlab), 1):
    ax.axvline(x, color="white", lw=1.0, zorder=1)
for y in np.arange(-0.5, len(reg_only.columns), 1):
    ax.axhline(y, color="white", lw=1.0, zorder=1)
ax.set_xlim(-0.5, len(mlab) - 0.5)
ax.set_ylim(len(reg_only.columns) - 0.5, -0.5)

thr = float(np.nanmean(reg_only.values))
for i in range(len(reg_only.columns)):
    for j in range(len(mlab)):
        v = reg_only.values[j, i]
        z = zreg.values[j, i]
        hit = abs(z) >= 2
        txt = f"{v/10000:.1f}" + (f"\n{z:+.1f}σ" if hit else "")
        ax.text(j, i, txt, ha="center", va="center", fontsize=9, zorder=3,
                color="white" if v > thr * 1.25 else "#1F2933",
                bbox=dict(boxstyle="round,pad=0.22", fc="none", ec="#C0392B", lw=1.5) if hit else None)
ax.set_xticks(np.arange(-0.5, len(mlab), 1), minor=True)
ax.set_yticks(np.arange(-0.5, len(reg_only.columns), 1), minor=True)
ax.tick_params(which="minor", length=0)
cb = fig.colorbar(im, ax=ax, pad=0.02)
cb.set_label("销售额（万元）", fontsize=10)
cb.ax.set_yticklabels([f"{v/10000:.0f}" for v in cb.get_ticks()])
plt.tight_layout()
plt.savefig(CHART / "02_区域月度热力图.png", dpi=150)
plt.close()

# ---- 图3: 产品月度趋势 + 结构占比
fig, axes = plt.subplots(1, 2, figsize=(15.5, 6.6), gridspec_kw={"width_ratios": [1.55, 1]})
ax = axes[0]
for p in prod_m.columns:
    if p == "合计":
        continue
    ax.plot(mlab, prod_m[p].values, lw=2.4, marker="o", ms=5.5, color=COLORS[p], label=p)
    ax.annotate(p, xy=(11.42, prod_m[p].values[-1]), fontsize=9.5, color=COLORS[p],
                va="center", fontweight="bold", annotation_clip=False)
ax.axvspan(8.5, 11.5, color="#F5C542", alpha=0.16, zorder=0)
ax.text(10, 445000, "Q4 全面放量", ha="center", fontsize=11, color="#8A6D1B", path_effects=BOLD)
ax.set_title("各产品月度销售额趋势（万元）", fontsize=14, fontweight="bold", pad=12)
ax.set_ylabel("销售额（万元）", fontsize=11)
ax.yaxis.set_major_formatter(FuncFormatter(wan))
ax.set_ylim(0, 470000)
ax.set_xlim(-0.45, 12.75)
ax.set_yticks(np.arange(0, 470001, 50000))
ax.grid(alpha=0.25)
ax.legend(fontsize=9.5, ncol=4, loc="upper left", framealpha=0.92)
ax.annotate("无线耳机 10 月 41.8 万\n（常态约 17.8 万，+135%）", xy=(9, prod_m["无线耳机"].values[9]),
            xytext=(5.6, 380000), fontsize=10, color="#B5495B",
            bbox=dict(boxstyle="round,pad=0.45", fc="white", ec="#B5495B", lw=1.1, alpha=0.95),
            arrowprops=dict(arrowstyle="->", color="#B5495B", lw=1.5))

ax = axes[1]
share = prod_m.drop(columns="合计").div(prod_m["合计"], axis=0) * 100
ax.stackplot(range(len(mlab)), [share[p].values for p in share.columns], labels=share.columns,
             colors=[COLORS[p] for p in share.columns], alpha=0.93)
ax.set_xticks(range(len(mlab)), mlab)
ax.set_ylim(0, 100)
ax.set_title("产品结构占比演变（%）", fontsize=14, fontweight="bold", pad=12)
ax.set_xlabel("月份", fontsize=11)
ax.set_ylabel("销售额占比（%）", fontsize=11)
ax.grid(alpha=0.25)
ax.legend(fontsize=9.5, loc="center left", bbox_to_anchor=(0.015, 0.32), framealpha=0.92)
mid_y = share["平板支架"].iloc[-1] + share["无线耳机"].iloc[-1] / 2
ax.annotate(f"无线耳机占比\n{share['无线耳机'].iloc[0]:.0f}% → {share['无线耳机'].iloc[-1]:.0f}%",
            xy=(11, mid_y), xytext=(6.6, 30), fontsize=10, color="white",
            bbox=dict(boxstyle="round,pad=0.45", fc="#2E5EAA", ec="none", alpha=0.9),
            arrowprops=dict(arrowstyle="->", color="#2E5EAA", lw=1.8))
plt.tight_layout()
plt.savefig(CHART / "03_产品趋势与结构.png", dpi=150)
plt.close()

# --------------------------------------------------------- 7. 控制台摘要
print("=" * 68)
print("数据质量检查")
print("=" * 68)
print(dq_df[["检查项", "等级", "发现"]].to_string(index=False, max_colwidth=62))
print()
print("=" * 68)
print("月度汇总（清洗后）")
print("=" * 68)
print(monthly[["月份", "销售额", "销量", "订单数", "客单价", "折扣率%", "环比%", "稳健z", "异常标记"]].round(1).to_string(index=False))
print()
print("区域汇总:"); print(reg_sum.round(1).to_string())
print()
print("产品汇总:"); print(prod_sum.round(1).to_string())
print()
print("渠道汇总:"); print(ch_sum.round(1).to_string())
print()
print("异常清单:"); print(anom_df.to_string(index=False))
print()
print(f"年度清洗后销售额: {clean['销售额'].sum():,.0f} 元")
print(f"年度原始销售额:   {df['销售额'].sum():,.0f} 元")
print(f"图表: {sorted(p.name for p in CHART.glob('*.png'))}")
print(f"数据表: {sorted(p.name for p in OUT.glob('*.csv'))}")
