#!/usr/bin/env python3
"""Extract TX near-month ticks from Taifex Daily_YYYY_MM_DD.zip files.
Near month = single-month TX expiry (no spread '/') with max volume that day.
Volume in source is B+S, so contracts = qty/2.
Trading day D = night session D-1 15:00 -> D 05:00, day session D 08:45-13:45.
Output compact JSON: per day ticks as [sec_from_prev_15:00, price, vol]
"""
import csv, io, json, zipfile, pathlib, collections, sys, glob

def parse_zip(path):
    with zipfile.ZipFile(path) as z:
        names=[n for n in z.namelist() if n.lower().endswith('.rpt')]
        if not names: raise ValueError(f'no rpt in {path}')
        raw=z.read(names[0])
    text=raw.decode('big5', errors='replace')
    rows=[]
    vol_by_expiry=collections.Counter()
    rdr=csv.reader(io.StringIO(text))
    header=next(rdr)
    for row in rdr:
        if len(row)<6: continue
        if row[1].strip()!='TX': continue
        expiry=row[2].strip()
        if '/' in expiry: continue  # spread
        try:
            price=float(row[4]); qty=float(row[5])/2
        except ValueError:
            continue
        vol_by_expiry[expiry]+=qty
        rows.append((row[0].strip(), expiry, row[3].strip().zfill(6), price, qty))
    if not vol_by_expiry: raise ValueError(f'no TX in {path}')
    near=vol_by_expiry.most_common(1)[0][0]
    ticks=[]
    for date, expiry, t, price, qty in rows:
        if expiry!=near: continue
        hh,mm,ss=int(t[0:2]),int(t[2:4]),int(t[4:6])
        # seconds from previous calendar day 15:00
        # file contains prev date evening + file date early/day; distinguish by hour:
        # hh>=15 -> prev evening (offset 0..), hh<15 -> after midnight/day (+9h from 15:00 to 00:00)
        if hh>=15:
            sec=(hh-15)*3600+mm*60+ss
        else:
            sec=9*3600+hh*3600+mm*60+ss
        ticks.append([sec, int(price) if price==int(price) else price, int(qty) if qty==int(qty) else qty])
    ticks.sort(key=lambda x:x[0])
    return near, dict(vol_by_expiry), ticks

def main(patterns):
    files=[]
    for pat in patterns: files+=glob.glob(pat)
    files=sorted(set(files))
    days=[]
    for f in files:
        name=pathlib.Path(f).name
        # Daily_2026_12_11.zip or browser-download-...-Daily_2026_12_11.zip
        import re
        m=re.search(r'Daily_(\d{4})_(\d{2})_(\d{2})\.zip', name)
        if not m: print('skip',name); continue
        date=f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
        # filter fake zip
        if pathlib.Path(f).stat().st_size<100_000:
            print(date,'SKIP small/fake',pathlib.Path(f).stat().st_size); continue
        try:
            near, vols, ticks=parse_zip(f)
        except Exception as e:
            print(date,'SKIP unreadable/truncated source:',e); continue
        o=ticks[0][1]; c=ticks[-1][1]; h=max(t[1] for t in ticks); l=min(t[1] for t in ticks)
        vol=sum(t[2] for t in ticks)
        print(date, near, 'ticks',len(ticks),'vol',vol,'O/H/L/C',o,h,l,c,'expiry_vols',vols)
        days.append({'date':date,'contract':near,'ticks':ticks})
    days.sort(key=lambda d:d['date'])
    out=pathlib.Path.home()/'workspace/taifex/out/tx_near_month.json'
    out.write_text(json.dumps({'symbol':'TX','name':'台指期近月','days':days},ensure_ascii=False,separators=(',',':')))
    print('wrote',out, out.stat().st_size)

if __name__=='__main__':
    main(sys.argv[1:] or [str(pathlib.Path.home()/'workspace/browser_downloads/**/Daily_*.zip')])
