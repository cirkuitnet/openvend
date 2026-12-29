import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/photo_files.dart';
import '../theme.dart';

/// The picture at [url]. Our own photos come in a [size] too: small or medium, without it as stored.
ImageProvider photoImage(WidgetRef ref, String url, {String? size}) {
  final own = url.startsWith('/');
  final (:uri, :headers) = ref.watch(resourceProvider(own && size != null ? '$url?size=$size' : url));
  return own
      ? ownPhoto(uri, headers)
      : NetworkImage('$uri', headers: headers, webHtmlElementStrategy: WebHtmlElementStrategy.prefer);
}

/// A photo from the server, or from a marketplace (review screens). Marketplace hosts don't
/// send CORS headers, so in the browser those use a plain <img> element.
class PhotoView extends ConsumerWidget {
  const PhotoView(this.url, {super.key, this.fit = BoxFit.cover, this.label, this.thumbnail});
  final String? url;
  final BoxFit fit;
  final String? label;

  /// About how large the photo is shown, in logical pixels, where that is small. Our own photos
  /// then come as a small version, and phones don't keep a larger one in memory. Without it they
  /// come large enough to fill the screen.
  final double? thumbnail;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final placeholder = ColoredBox(
      color: context.colors.surfaceContainerHighest,
      child: Center(child: Icon(Icons.photo_outlined, color: context.colors.outline)),
    );
    if (url == null) return placeholder;
    var image = photoImage(ref, url!, size: thumbnail == null ? 'medium' : 'small');
    if (thumbnail != null && !kIsWeb) {
      // Twice the size, so a long photo cropped to a square stays sharp.
      final pixels = (thumbnail! * MediaQuery.devicePixelRatioOf(context) * 2).round();
      image = ResizeImage(image, width: pixels, height: pixels, policy: ResizeImagePolicy.fit);
    }
    return Image(
      image: image,
      fit: fit,
      semanticLabel: label,
      excludeFromSemantics: label == null,
      errorBuilder: (_, _, _) => placeholder,
      frameBuilder: (_, child, frame, sync) =>
          sync || frame != null ? child : ColoredBox(color: context.colors.surfaceContainerHighest),
    );
  }
}
