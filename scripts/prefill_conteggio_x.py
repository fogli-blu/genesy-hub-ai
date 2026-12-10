import json
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

NS_TABLE = "urn:oasis:names:tc:opendocument:xmlns:table:1.0"
NS_TEXT = "urn:oasis:names:tc:opendocument:xmlns:text:1.0"
NS_OFFICE = "urn:oasis:names:tc:opendocument:xmlns:office:1.0"


def register_all_namespaces(xml_bytes):
    # Registra tutti i namespace presenti nel tag root (inclusi quelli usati solo negli attributi come xmlns:of)
    head = xml_bytes[:8192].decode("utf-8", errors="ignore")
    for prefix, uri in re.findall(r'xmlns:([A-Za-z0-9_-]+)="([^"]+)"', head):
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

        # Intestazioni commessa su Foglio1
        riferimento_cliente = f"{data.get('cliente', '')} ({data.get('code', '')})".strip()
        write_rc(2, 1, riferimento_cliente)                 # B2 (usato anche da K4 =[.B2])
        if data.get("posatore"):
            write_rc(2, 3, data.get("posatore"))            # D2 accanto a C2='POSATORE'
        if data.get("agente"):
            write_rc(5, 4, data.get("agente"))              # E5 accanto a D5='commerciale'
        write_rc(22, 10, data.get("code", ""))              # K22 accanto a J22='RIF:'

        # Materiali / lavorazioni al cliente in righe 24..41 (col A=0 desc, E=4 unità, F=5 qty, G=6 prezzo)
        items = data.get("items") or []
        for i, item in enumerate(items[:18]):
            r_num = 24 + i
            write_rc(r_num, 0, item.get("description", ""))
            if item.get("uom"):
                write_rc(r_num, 4, item.get("uom", ""))
            qty = item.get("qty")
            if qty is not None and qty != "":
                try:
                    write_rc(r_num, 5, float(qty), is_number=True)
                except (ValueError, TypeError):
                    pass
            price = item.get("unit_price")
            if price is not None and price != "":
                try:
                    write_rc(r_num, 6, float(price), is_number=True)
                except (ValueError, TypeError):
                    pass

        # Costi materiali (fatture acquisto / listino magazzino / DDT) in A6:B21 (sommati in B4 -> spese imp D19)
        costs = data.get("material_costs") or []
        for i, cost in enumerate(costs[:16]):
            r_num = 6 + i
            write_rc(r_num, 0, cost.get("description", ""))
            tot_cost = cost.get("total_cost")
            if tot_cost is None or tot_cost == "":
                try:
                    q_val = float(cost.get("qty") or 0)
                    u_val = float(cost.get("unit_cost") or 0)
                    if q_val > 0 and u_val > 0:
                        tot_cost = round(q_val * u_val, 2)
                except (ValueError, TypeError):
                    tot_cost = ""
            if tot_cost is not None and tot_cost != "":
                try:
                    write_rc(r_num, 1, round(float(tot_cost), 2), is_number=True)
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
