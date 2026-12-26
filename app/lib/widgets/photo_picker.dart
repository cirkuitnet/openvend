import 'dart:typed_data';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:image_picker/image_picker.dart';
import 'package:material_ui/material_ui.dart';

import 'states.dart';

typedef PickedPhoto = ({Uint8List bytes, String name, String type});

const _typeByExtension = {
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'png': 'image/png',
  'webp': 'image/webp',
  'gif': 'image/gif',
  'avif': 'image/avif',
  'heic': 'image/heic',
  'heif': 'image/heif',
};

String? _imageType(XFile file) {
  final reported = file.mimeType;
  if (reported != null && _typeByExtension.containsValue(reported)) return reported;
  return _typeByExtension[file.name.split('.').last.toLowerCase()];
}

/// Photos from the camera or the device. Says so when a file isn't one.
Future<List<PickedPhoto>> pickPhotos(BuildContext context) async {
  final source = kIsWeb ? ImageSource.gallery : await _askSource(context);
  if (source == null) return const [];
  // Plenty for every marketplace, and a fraction of what phone cameras produce.
  const side = 2400.0;
  const quality = 88;
  final picker = ImagePicker();
  final files = source == ImageSource.camera
      ? [?await picker.pickImage(source: source, maxWidth: side, maxHeight: side, imageQuality: quality)]
      : await picker.pickMultiImage(maxWidth: side, maxHeight: side, imageQuality: quality);
  final skipped = <String>[];
  final picked = <PickedPhoto>[];
  for (final f in files) {
    final type = _imageType(f);
    if (type == null) {
      skipped.add(f.name);
    } else {
      picked.add((bytes: await f.readAsBytes(), name: f.name, type: type));
    }
  }
  if (skipped.isNotEmpty && context.mounted) {
    showMessage(context, 'Not a photo OpenVend can use: ${skipped.join(', ')}');
  }
  return picked;
}

Future<ImageSource?> _askSource(BuildContext context) => showModalBottomSheet<ImageSource>(
  context: context,
  useRootNavigator: true,
  builder: (context) => SafeArea(
    child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        ListTile(
          leading: const Icon(Icons.photo_camera_outlined),
          title: const Text('Take a photo'),
          onTap: () => Navigator.pop(context, ImageSource.camera),
        ),
        ListTile(
          leading: const Icon(Icons.photo_library_outlined),
          title: const Text('Choose from your photos'),
          onTap: () => Navigator.pop(context, ImageSource.gallery),
        ),
      ],
    ),
  ),
);
