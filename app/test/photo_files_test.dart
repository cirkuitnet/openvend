import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:openvend/core/photo_files_io.dart';

void main() {
  late Directory folder;
  late HttpServer server;
  late int status;
  final asked = <(String, String?)>[];

  setUp(() async {
    asked.clear();
    status = 200;
    folder = await Directory.systemTemp.createTemp('photos');
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((r) async {
      asked.add((r.uri.path, r.headers.value('authorization')));
      r.response.statusCode = status;
      r.response.add(Uint8List(100)..fillRange(0, 100, 7));
      await r.response.close();
    });
  });
  tearDown(() async {
    await server.close(force: true);
    await folder.delete(recursive: true);
  });

  PhotoFiles files({int most = 1000}) => PhotoFiles(folder: () async => folder, most: most);
  Uri photo(int n) => Uri.parse('http://127.0.0.1:${server.port}/$n');
  Future<List<File>> kept() async =>
      Directory('${folder.path}/photos').existsSync() ? Directory('${folder.path}/photos').listSync().cast<File>() : [];
  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 60));

  test('a photo comes from the server once, also after a restart', () async {
    final first = files();
    expect(await first.read(photo(1)), null);
    expect(await first.download(photo(1), {'Authorization': 'Bearer x'}), hasLength(100));
    expect(asked, [('/1', 'Bearer x')]);
    await settle();
    expect(await files().read(photo(1)), hasLength(100));
  });

  test('an error is not kept as a photo', () async {
    status = 401;
    await expectLater(files().download(photo(1), {}), throwsA(isA<HttpException>()));
    await settle();
    expect(await kept(), isEmpty);
  });

  test('takes no more room than it may', () async {
    final all = files();
    for (var n = 0; n < 11; n++) {
      await all.download(photo(n), {});
      await settle();
    }
    expect(await kept(), hasLength(7));
    expect(await all.read(photo(0)), null);
    expect(await all.read(photo(10)), isNotNull);
  });

  test('signing out leaves nothing behind, not even what was on its way', () async {
    final all = files();
    await all.download(photo(1), {});
    await settle();
    final late = all.download(photo(2), {});
    await all.clear();
    await late;
    await settle();
    expect(await kept(), isEmpty);
    await all.download(photo(3), {});
    await settle();
    expect(await kept(), hasLength(1));
  });

  test('works without a place to keep them', () async {
    final none = PhotoFiles(folder: () async => throw const FileSystemException('no'));
    expect(await none.read(photo(1)), null);
    expect(await none.download(photo(1), {}), hasLength(100));
  });
}
