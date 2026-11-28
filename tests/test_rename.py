import os
import unittest

import vdl
from tests.support.app_case import AppCase


class RenameTest(AppCase):
    def test_rename_preserves_original_extension(self):
        old_path = self.finished_file(name="old.mp4")
        response = self.client.post("/api/rename/test0001", json={"filename": "new.webm"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json["filename"], "new.mp4")
        self.assertTrue(os.path.exists(old_path))
        row = vdl.db_get_download("test0001")
        self.assertEqual(row["filename"], old_path)
        self.assertEqual(row["display_filename"], "new.mp4")

    def test_rename_rejects_traversal_control_and_dot_names(self):
        self.finished_file()
        for filename in ("../escape", "a/b", "a\\b", "\x00", "a\nb", ".", ".."):
            with self.subTest(filename=filename):
                response = self.client.post(
                    "/api/rename/test0001", json={"filename": filename}
                )
                self.assertEqual(response.status_code, 400)

    def test_rename_accepts_occupied_name_and_reports_missing_source(self):
        path = self.finished_file()
        conflict = os.path.join(self.download_dir, "taken.mp4")
        with open(conflict, "wb") as output:
            output.write(b"taken")
        self.assertEqual(
            self.client.post("/api/rename/test0001", json={"filename": "taken"}).status_code,
            200,
        )
        with open(conflict, "rb") as output:
            self.assertEqual(output.read(), b"taken")
        os.remove(path)
        self.assertEqual(
            self.client.post("/api/rename/test0001", json={"filename": "gone"}).status_code,
            410,
        )

    def test_duplicate_display_names_leave_each_file_owned_by_its_entry(self):
        paths = {
            "first": self.finished_file("first", "First_first.mp4", b"first"),
            "second": self.finished_file("second", "Second_second.mp4", b"second"),
        }
        inodes = {key: os.stat(path).st_ino for key, path in paths.items()}
        vdl.db_update_download("first", requested_filename="First", display_filename="First.mp4")
        vdl.db_update_download("second", display_filename="Second.mp4")
        response = self.client.post("/api/rename/first", json={"filename": "Second.mp4"})
        self.assertEqual(response.json["filename"], "Second.mp4")
        vdl.init_db()
        for key, path in paths.items():
            row = vdl.db_get_download(key)
            self.assertEqual(row["filename"], path)
            self.assertEqual(row["display_filename"], "Second.mp4")
            self.assertEqual(os.stat(path).st_ino, inodes[key])
            with open(path, "rb") as media:
                self.assertEqual(media.read(), key.encode())
        self.assertEqual(vdl.db_get_download("first")["requested_filename"], "First")
        self.assertEqual(self.client.post("/api/remove/first").status_code, 200)
        self.assertFalse(os.path.exists(paths["first"]))
        self.assertTrue(os.path.exists(paths["second"]))


if __name__ == "__main__":
    unittest.main()
