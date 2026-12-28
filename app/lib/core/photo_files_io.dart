import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/painting.dart';
import 'package:path_provider/path_provider.dart';

/// A photo from our server, kept on the phone so a list looks the same without loading it again.
/// The file behind an address never changes.
ImageProvider ownPhoto(Uri uri, Map<String, String> headers) => StoredPhoto(uri, headers);

/// For signing out.
Future<void> forgetPhotos() => PhotoFiles.instance.clear();

@immutable
class StoredPhoto extends ImageProvider<StoredPhoto> {
  const StoredPhoto(this.uri, this.headers);
  final Uri uri;
  final Map<String, String> headers;

  @override
  Future<StoredPhoto> obtainKey(ImageConfiguration configuration) => SynchronousFuture(this);

  @override
  ImageStreamCompleter loadImage(StoredPhoto key, ImageDecoderCallback decode) =>
      MultiFrameImageStreamCompleter(codec: _load(decode), scale: 1, debugLabel: '$uri');

  Future<ui.Codec> _load(ImageDecoderCallback decode) async {
    Future<ui.Codec> show(Uint8List bytes) async => decode(await ui.ImmutableBuffer.fromUint8List(bytes));
    try {
      if (await PhotoFiles.instance.read(uri) case final stored?) {
        try {
          return await show(stored);
        } catch (_) {
          // A broken file: get it again.
        }
      }
      return await show(await PhotoFiles.instance.download(uri, headers));
    } catch (_) {
      // Not remembered as broken, so it is tried again the next time it is shown.
      scheduleMicrotask(() => PaintingBinding.instance.imageCache.evict(this));
      rethrow;
    }
  }

  @override
  bool operator ==(Object other) => other is StoredPhoto && other.uri == uri;
  @override
  int get hashCode => uri.hashCode;
}

/// Photos in the app's cache folder, which the system may empty when the phone runs out of room.
class PhotoFiles {
  PhotoFiles({this.folder = getApplicationCacheDirectory, this.most = 200 * 1024 * 1024});

  static PhotoFiles instance = PhotoFiles();

  final Future<Directory> Function() folder;

  /// In bytes. Above it the oldest go, down to three quarters.
  final int most;

  late final HttpClient _http = HttpClient()
    ..connectionTimeout = const Duration(seconds: 15)
    ..maxConnectionsPerHost = 8;

  Future<Directory?>? _opened;
  int _size = 0;
  bool _trimming = false;

  /// Goes up when everything is cleared, so a download that was under way isn't kept.
  int _round = 0;

  Future<Directory?> _open() => _opened ??= () async {
    try {
      final dir = await Directory('${(await folder()).path}/photos').create(recursive: true);
      await for (final f in dir.list()) {
        if (f is File) _size += await f.length();
      }
      return dir;
    } catch (_) {
      // No place to keep them: every photo comes from the server.
      return null;
    }
  }();

  Future<File?> _file(Uri uri) async => switch (await _open()) {
    final dir? => File('${dir.path}/${sha256.convert(utf8.encode('$uri'))}'),
    null => null,
  };

  Future<Uint8List?> read(Uri uri) async {
    try {
      final bytes = await (await _file(uri))?.readAsBytes();
      return bytes == null || bytes.isEmpty ? null : bytes;
    } on FileSystemException {
      return null;
    }
  }

  Future<Uint8List> download(Uri uri, Map<String, String> headers) async {
    final round = _round;
    final bytes = await () async {
      final request = await _http.getUrl(uri);
      headers.forEach(request.headers.set);
      final response = await request.close();
      if (response.statusCode != HttpStatus.ok) {
        await response.drain<void>();
        throw HttpException('The server answered ${response.statusCode}', uri: uri);
      }
      return consolidateHttpClientResponseBytes(response);
    }().timeout(const Duration(minutes: 1));
    if (bytes.isEmpty) throw HttpException('Empty photo', uri: uri);
    unawaited(_keep(uri, bytes, round));
    return bytes;
  }

  Future<void> _keep(Uri uri, Uint8List bytes, int round) async {
    try {
      final file = await _file(uri);
      if (file == null || round != _round) return;
      // Written next to its place first, so nobody reads half a file.
      final part = File('${file.path}.${identityHashCode(bytes)}');
      await part.writeAsBytes(bytes);
      if (round != _round) {
        await part.delete();
        return;
      }
      await part.rename(file.path);
      _size += bytes.length;
      if (_size > most) await _trim(file.parent);
    } on FileSystemException {
      // No room, or cleared in the meantime. It was shown all the same.
    }
  }

  Future<void> _trim(Directory dir) async {
    if (_trimming) return;
    _trimming = true;
    try {
      final files = <(File, FileStat)>[
        await for (final f in dir.list())
          if (f is File) (f, await f.stat()),
      ]..sort((a, b) => a.$2.modified.compareTo(b.$2.modified));
      _size = files.fold(0, (sum, f) => sum + f.$2.size);
      for (final (file, stat) in files) {
        if (_size <= most * 3 ~/ 4) break;
        await file.delete();
        _size -= stat.size;
      }
    } finally {
      _trimming = false;
    }
  }

  Future<void> clear() async {
    _round++;
    final dir = await _open();
    _opened = null;
    _size = 0;
    try {
      await dir?.delete(recursive: true);
    } on FileSystemException {
      // Nothing there.
    }
  }
}
