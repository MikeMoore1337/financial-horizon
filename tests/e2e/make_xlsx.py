"""Generate a tiny *synthetic* XLSX with only Python's standard library."""
from __future__ import annotations
import sys
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
from xml.sax.saxutils import escape

def worksheet(with_loan=False, extra=False, review=False, payday=False, february=False):
 cells={
  "A1":"Кредитная нагрузка",
  "I1":"Зарплата, 15 число","J2":82000,
  "I3":"Интернет E2E","J3":850,"K3":"22 число",
  "I15":"Аванс, 30 число","J16":83000,
  "I17":"Продукты E2E","J17":1500,"K17":"18 число",
 }
 if with_loan:
  cells.update({"A3":"Банк E2E","B3":"Кредит","D3":5000,"E3":12,
                "F3":"2028-12-15","G3":100000,
                "I4":"Платёж Банк E2E","J4":5000,"K4":"20 число"})
 if extra:
  cells.update({"I5":"Транспорт E2E","J5":900,"K5":"24 число","L5":"Раз в 3 мес"})
 if review:
  cells.update({"I6":"Годовой расход E2E","K6":"7 апреля","L6":"8400 в год / 700 в мес","M6":"уже есть",
                "I7":"Частичная оплата E2E","J7":1200,"K7":"22 число","L7":"300 сервис А (уже оплатил), 900 сервис Б",
                "A4":"Карта E2E","B4":"Кредитная карта","C4":75000,"E4":18})
 if payday or february:
  cells={
   "A1":"Кредитная нагрузка","A2":"Банк","B2":"Тип долга",
   "I1":"Зарплата, 15 число","J1":"Сумма","K1":"Дата платежа","I2":"+","J2":10000,
   "I6":"Аванс, 30 число","J6":"Сумма","K6":"Дата платежа","I7":"+","J7":20000,
   "I8":"Первый взнос","J8":2400,"K8":"10 января 2027","L8":"Разово",
   "I9":"Второй взнос","J9":3600,"K9":"11 января 2027","L9":"Разово",
  }
 if february:
  cells.update({"A3":"Банк E2E","B3":"Кредит","D3":2500,"E3":0,"G3":50000,
                "I8":"Кредит Банк E2E","J8":2500,"K8":"10 число","L8":"Обычный взнос",
                "I9":"Досрочный взнос","J9":2500,"K9":"11 марта 2027",
                "I10":"Разовый расход","J10":1000,"K10":"29 марта 2027","L10":"Разово"})
 rows=[]
 for n in sorted({int(''.join(c for c in k if c.isdigit())) for k in cells}):
  xs=[]
  for ref,value in cells.items():
   if int(''.join(c for c in ref if c.isdigit()))!=n:continue
   if isinstance(value,(float,int)):
    xs.append(f'<c r="{ref}"><v>{value}</v></c>')
   else:
    xs.append(f'<c r="{ref}" t="inlineStr"><is><t>{escape(value)}</t></is></c>')
  rows.append(f'<row r="{n}">{"".join(xs)}</row>')
 return '<?xml version="1.0" encoding="UTF-8"?>' + (
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  '<sheetData>'+"".join(rows)+'</sheetData></worksheet>')

def build(path:Path, with_loan=False, extra=False, review=False, payday=False, february=False):
 path.parent.mkdir(parents=True,exist_ok=True)
 with ZipFile(path,'w',ZIP_DEFLATED,compresslevel=6) as z:
  z.writestr("[Content_Types].xml",'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>')
  z.writestr("xl/workbook.xml",'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Расходы" sheetId="1" r:id="rId1"/></sheets></workbook>')
  z.writestr("xl/_rels/workbook.xml.rels",'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
  z.writestr("xl/worksheets/sheet1.xml",worksheet(with_loan, extra, review, payday, february))

if __name__=="__main__":
 build(Path(sys.argv[1]), "--with-loan" in sys.argv[2:], "--extra" in sys.argv[2:], "--review" in sys.argv[2:], "--payday" in sys.argv[2:], "--february" in sys.argv[2:])
