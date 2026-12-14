import json
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS_TABLE = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"
NS_TEXT = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"
NS_OFFICE = "urn:oasis:names:tc:opendocument:xmlns:office:1.0"
NS_STYLE = "urn:oasis:names:tc:opendocument:xmlns:style:1.0"
NS_FO = "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"


def register_all_namespaces(xml_bytes):
    # Registra tutti i namespace presenti nel tag root (inclusi quelli usati solo negli attributi come xmlns:of)
    head = xml_bytes[:8192].decode("utf-8", errors="ignore")
    for prefix, uri in re.findall(r'xmlns:([A-Za-z0-9_-]+)="([^"]+)"', head):
        if not re.match(r'^ns\d+$', prefix):
            ET.register_namespace(prefix, uri)
    ET.register_namespace("of", "urn:oasis:names:tc:opendocument:xmlns:of:1.2")


def set_cell_value(cell, value, is_number=False):
    for p in list(cell.findall(f"{{{NS_TEXT}}}p")):
        cell.remove(p)

    # Remove old value attributes
    for attr in [
        f"{{{NS_OFFICE}}}value-type",
        f"{{{NS_OFFICE}}}value",
        f"{{{NS_OFFICE}}}string-value",
    ]:
        if attr in cell.attrib:
            del cell.attrib[attr]

    if is_number and value is not None and value != "":
        num = float(value)
        cell.set(f"{{{NS_OFFICE}}}value-type", "float")
        cell.set(f"{{{NS_OFFICE}}}value", str(num))
        p = ET.SubElement(cell, f"{{{NS_TEXT}}}p")
        p.text = str(num).replace(".", ",")
    else:
        txt = "" if value is None else str(value)
        cell.set(f"{{{NS_OFFICE}}}value-type", "string")
        p = ET.SubElement(cell, f"{{{NS_TEXT}}}p")
        p.text = txt


def get_or_create_cell_in_row(row, target_col_idx):
    tag_cell = f"{{{NS_TABLE}}}table-cell"
    tag_cov = f"{{{NS_TABLE}}}covered-table-cell"
    cells = [el for el in list(row) if el.tag in (tag_cell, tag_cov)]
    cur_idx = 0
    for cell in cells:
        rep = int(cell.attrib.get(f"{{{NS_TABLE}}}number-columns-repeated", "1"))
        if cur_idx <= target_col_idx < cur_idx + rep:
            if rep == 1:
                return cell
            # Split repeated cell so we only modify target_col_idx
            before = target_col_idx - cur_idx
            after = (cur_idx + rep) - target_col_idx - 1
            style = cell.attrib.get(f"{{{NS_TABLE}}}style-name")
            pos = list(row).index(cell)
            row.remove(cell)
            insert_at = pos
            if before > 0:
                c_before = ET.Element(cell.tag)
                if style:
                    c_before.set(f"{{{NS_TABLE}}}style-name", style)
                c_before.set(f"{{{NS_TABLE}}}number-columns-repeated", str(before))
                row.insert(insert_at, c_before)
                insert_at += 1
            c_target = ET.Element(tag_cell)
            if style:
                c_target.set(f"{{{NS_TABLE}}}style-name", style)
            row.insert(insert_at, c_target)
            insert_at += 1
            if after > 0:
                c_after = ET.Element(cell.tag)
                if style:
                    c_after.set(f"{{{NS_TABLE}}}style-name", style)
                c_after.set(f"{{{NS_TABLE}}}number-columns-repeated", str(after))
                row.insert(insert_at, c_after)
            return c_target
        cur_idx += rep

    # Append empty cell if row is shorter
    if target_col_idx > cur_idx:
        pad = ET.Element(tag_cell)
        pad.set(f"{{{NS_TABLE}}}number-columns-repeated", str(target_col_idx - cur_idx))
        row.append(pad)
    c_new = ET.Element(tag_cell)
    row.append(c_new)
    return c_new


def read_cell_text(row, col_0based):
    tag_cell = f"{{{NS_TABLE}}}table-cell"
    tag_cov = f"{{{NS_TABLE}}}covered-table-cell"
    cells = [el for el in list(row) if el.tag in (tag_cell, tag_cov)]
    cur_idx = 0
    for cell in cells:
        rep = int(cell.attrib.get(f"{{{NS_TABLE}}}number-columns-repeated", "1"))
        if cur_idx <= col_0based < cur_idx + rep:
            if cell.tag == tag_cov:
                return "", None
            val_attr = cell.attrib.get(f"{{{NS_OFFICE}}}value")
            txt = " ".join("".join(p.itertext()) for p in cell.findall(f"{{{NS_TEXT}}}p")).strip()
            return txt, val_attr
        cur_idx += rep
    return "", None


def read_agent_edits(agent_ods_path):
    if not agent_ods_path or not os.path.exists(agent_ods_path):
        return None
    try:
        with zipfile.ZipFile(agent_ods_path, "r") as zin:
            root = ET.fromstring(zin.read("content.xml"))
            table = root.find(f".//{{{NS_TABLE}}}table")
            if table is None:
                return None
            rows = list(table.findall(f"{{{NS_TABLE}}}table-row"))

            def get_rc(r_1, c_0):
                idx = r_1 - 1
                if idx < 0 or idx >= len(rows):
                    return "", None
                return read_cell_text(rows[idx], c_0)

            edits = {"cells": [], "sale_rows": []}
            # Posatore (G2, G3 -> col 6), Note (D8..D11 -> col 3), Mano d'opera (J8..L14 -> cols 9,10,11), Extra (J26..L32 -> cols 9,10,11)
            coords = [(2, 6), (3, 6)]
            for r in range(8, 12):
                coords.append((r, 3))
            for r in range(8, 15):
                coords.extend([(r, 9), (r, 10), (r, 11)])
            for r in range(26, 33):
                coords.extend([(r, 9), (r, 10), (r, 11)])

            for r_1, c_0 in coords:
                txt, val_attr = get_rc(r_1, c_0)
                if txt or val_attr is not None:
                    edits["cells"].append((r_1, c_0, txt, val_attr))

            # Righe vendita A24..G41
            for r_1 in range(24, 42):
                desc, _ = get_rc(r_1, 0)
                uom, _ = get_rc(r_1, 4)
                q_txt, q_val = get_rc(r_1, 5)
                p_txt, p_val = get_rc(r_1, 6)
                if desc or uom or q_txt or p_txt:
                    edits["sale_rows"].append((r_1, desc, uom, q_val or q_txt, p_val or p_txt))
            return edits
    except Exception:
        return None


def main():
    if len(sys.argv) < 4:
        print("Usage: prefill_conteggio_x.py <template.ods> <output.ods> <payload.json>", file=sys.stderr)
        sys.exit(1)

    template_path, output_path, payload_path = sys.argv[1], sys.argv[2], sys.argv[3]
    with open(payload_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    with zipfile.ZipFile(template_path, "r") as zin:
        content_bytes = zin.read("content.xml")
        register_all_namespaces(content_bytes)
        root = ET.fromstring(content_bytes)

        table = root.find(f".//{{{NS_TABLE}}}table")
        if table is None:
            raise RuntimeError("Foglio1 non trovato nel modello ODS.")

        rows = list(table.findall(f"{{{NS_TABLE}}}table-row"))

        def write_rc(row_1based, col_0based, val, is_number=False):
            idx = row_1based - 1
            if idx < 0 or idx >= len(rows):
                return
            cell = get_or_create_cell_in_row(rows[idx], col_0based)
            set_cell_value(cell, val, is_number=is_number)

        def write_rc_formula(row_1based, col_0based, formula, cached_val=None):
            idx = row_1based - 1
            if idx < 0 or idx >= len(rows):
                return
            cell = get_or_create_cell_in_row(rows[idx], col_0based)
            set_cell_value(cell, cached_val if cached_val is not None else 0, is_number=True)
            cell.set(f"{{{NS_TABLE}}}formula", formula)

        # Nel modello Admin (conteggi_XOK2.ods) le colonne B=Q.tà e C=Prezzo Unit. spostano le colonne >=1 di +2
        col_shift = 2 if not data.get("skip_costs") else 0

        # Intestazioni commessa su Foglio1
        riferimento_cliente = f"{data.get('cliente', '')} ({data.get('code', '')})".strip()
        write_rc(2, 1 + col_shift, riferimento_cliente)                 # B2 / D2
        if data.get("posatore"):
            write_rc(2, 3 + col_shift, data.get("posatore"))            # D2 / F2
        if data.get("agente"):
            if not data.get("skip_costs"):
                write_rc(2, 0, data.get("agente"))                      # A2: agente della commessa
            write_rc(5, 4 + col_shift, data.get("agente"))              # E5 / G5 accanto a 'commerciale'
        write_rc(22, 10 + col_shift, data.get("code", ""))              # K22 / M22

        # Materiali / lavorazioni al cliente in righe 24..41 (desc=0, uom=4+shift, qty=5+shift, price=6+shift)
        items = data.get("items") or []
        for i, item in enumerate(items[:18]):
            r_num = 24 + i
            write_rc(r_num, 0, item.get("description", ""))
            if item.get("uom"):
                write_rc(r_num, 4 + col_shift, item.get("uom", ""))
            qty = item.get("qty")
            if qty is not None and qty != "":
                try:
                    write_rc(r_num, 5 + col_shift, float(qty), is_number=True)
                except (ValueError, TypeError):
                    pass
            price = item.get("unit_price")
            if price is not None and price != "":
                try:
                    write_rc(r_num, 6 + col_shift, float(price), is_number=True)
                except (ValueError, TypeError):
                    pass

        # Costi materiali (DDT valorizzati da fatture acquisto / listino acquisti) in A6:D21 (solo per Admin, mai su file agente)
        if not data.get("skip_costs"):
            costs = data.get("material_costs") or []
            # Inserisce righe intestazione per ogni DDT se il totale (righe + intestazioni) entra nelle 16 righe A6:D21
            distinct_ddts = []
            for c in costs:
                lbl = (c.get("ddt_label") or "").strip()
                if lbl and (not distinct_ddts or distinct_ddts[-1] != lbl):
                    distinct_ddts.append(lbl)
            use_ddt_headers = bool(distinct_ddts) and (len(costs) + len(distinct_ddts) <= 16)

            excel_rows = []
            last_ddt = None
            for c in costs:
                lbl = (c.get("ddt_label") or "").strip()
                dt = (c.get("ddt_date") or "").strip()
                if use_ddt_headers and lbl and lbl != last_ddt:
                    dt_it = ""
                    if len(dt) == 10 and dt[4] == "-" and dt[7] == "-":
                        dt_it = f" del {dt[8:10]}/{dt[5:7]}/{dt[0:4]}"
                    excel_rows.append({"_header": f"── {lbl}{dt_it} ──"})
                    last_ddt = lbl
                excel_rows.append(c)

            for i, cost in enumerate(excel_rows[:16]):
                r_num = 6 + i
                if cost.get("_header"):
                    auto_styles = root.find(f".//{{{NS_OFFICE}}}automatic-styles")
                    if auto_styles is not None:
                        for s_name, is_bold in [("ce_ddt_hdr", True), ("ce_ddt_white", False)]:
                            if not any(el.attrib.get(f"{{{NS_STYLE}}}name") == s_name for el in auto_styles):
                                st_w = ET.SubElement(auto_styles, f"{{{NS_STYLE}}}style", {
                                    f"{{{NS_STYLE}}}name": s_name,
                                    f"{{{NS_STYLE}}}family": "table-cell",
                                    f"{{{NS_STYLE}}}parent-style-name": "Default",
                                })
                                ET.SubElement(st_w, f"{{{NS_STYLE}}}table-cell-properties", {
                                    f"{{{NS_FO}}}background-color": "#ffffff",
                                    f"{{{NS_FO}}}border": "0.06pt solid #000000",
                                })
                                if is_bold:
                                    ET.SubElement(st_w, f"{{{NS_STYLE}}}text-properties", {
                                        f"{{{NS_FO}}}font-weight": "bold",
                                    })
                    write_rc(r_num, 0, cost["_header"])
                    get_or_create_cell_in_row(rows[r_num - 1], 0).set(f"{{{NS_TABLE}}}style-name", "ce_ddt_hdr")
                    for c_w in (1, 2, 3):
                        get_or_create_cell_in_row(rows[r_num - 1], c_w).set(f"{{{NS_TABLE}}}style-name", "ce_ddt_white")
                    continue
                write_rc(r_num, 0, cost.get("description", ""))
                q_val = None
                u_val = None
                try:
                    if cost.get("qty") not in (None, ""):
                        q_val = float(cost.get("qty"))
                        write_rc(r_num, 1, q_val, is_number=True)
                except (ValueError, TypeError):
                    q_val = None
                try:
                    if cost.get("unit_cost") not in (None, ""):
                        u_val = float(cost.get("unit_cost"))
                        write_rc(r_num, 2, u_val, is_number=True)
                except (ValueError, TypeError):
                    u_val = None

                tot_cost = cost.get("total_cost")
                if (tot_cost is None or tot_cost == "") and q_val is not None and u_val is not None:
                    tot_cost = round(q_val * u_val, 2)
                if q_val is not None and u_val is not None:
                    cached = round(float(tot_cost), 2) if tot_cost not in (None, "") else round(q_val * u_val, 2)
                    write_rc_formula(r_num, 3, f"of:=[.B{r_num}]*[.C{r_num}]", cached_val=cached)
                elif tot_cost is not None and tot_cost != "":
                    try:
                        write_rc(r_num, 3, round(float(tot_cost), 2), is_number=True)
                    except (ValueError, TypeError):
                        pass

        # Se presente il file compilato dall'agente, fonde le sue modifiche (Note, Posatore, mano d'opera, righe vendita) nel file Admin completo
        agent_edits = read_agent_edits(data.get("agent_ods_path")) if not data.get("skip_costs") else None
        if agent_edits:
            for r_1, c_0, txt, val_attr in agent_edits.get("cells", []):
                target_c = c_0 + col_shift if c_0 >= 1 else c_0
                if val_attr is not None:
                    try:
                        write_rc(r_1, target_c, float(val_attr), is_number=True)
                        continue
                    except (ValueError, TypeError):
                        pass
                if txt:
                    write_rc(r_1, target_c, txt)
            for r_1, desc, uom, q_v, p_v in agent_edits.get("sale_rows", []):
                if desc:
                    write_rc(r_1, 0, desc)
                if uom:
                    write_rc(r_1, 4 + col_shift, uom)
                for c_idx, v in [(5 + col_shift, q_v), (6 + col_shift, p_v)]:
                    if v not in (None, ""):
                        try:
                            write_rc(r_1, c_idx, float(str(v).replace(",", ".")), is_number=True)
                        except (ValueError, TypeError):
                            pass

        new_content = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        # Assicura che xmlns:of resti dichiarato sul tag root anche se usato solo in table:formula="of:=..."
        if b'xmlns:of=' not in new_content[:4096]:
            new_content = new_content.replace(
                b'<office:document-content ',
                b'<office:document-content xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" ',
                1
            )

        os.makedirs(os.path.dirname(output_path), exist_ok=True)
        with zipfile.ZipFile(output_path, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                if item.filename == "content.xml":
                    zout.writestr(item, new_content)
                else:
                    zout.writestr(item, zin.read(item.filename))


if __name__ == "__main__":
    main()
