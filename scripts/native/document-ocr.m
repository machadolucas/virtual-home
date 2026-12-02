#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>
#import <math.h>

static const size_t maxEdge = 2200;
// Current photo derivatives fit inside 2048px. Check legacy originals before asking
// ImageIO to decode them, since a small output does not bound a PNG decoder's input.
static const uint64_t maxPhotoPixels = 64000000;

static CGImageRef photo(NSURL *url, BOOL *tooLarge) {
    NSDictionary *uncached = @{ (__bridge NSString *)kCGImageSourceShouldCache: @NO };
    CGImageSourceRef source = CGImageSourceCreateWithURL((__bridge CFURLRef)url, (__bridge CFDictionaryRef)uncached);
    if (!source) return NULL;
    NSDictionary *properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, (__bridge CFDictionaryRef)uncached));
    uint64_t width = [properties[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedLongLongValue];
    uint64_t height = [properties[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedLongLongValue];
    if (!width || !height || width > maxPhotoPixels / height) {
        *tooLarge = width && height;
        CFRelease(source);
        return NULL;
    }
    NSDictionary *options = @{
        (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
        (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(maxEdge),
    };
    CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
    CFRelease(source);
    return image;
}

static CGImageRef pdfPage(NSURL *url, size_t number) {
    CGPDFDocumentRef doc = CGPDFDocumentCreateWithURL((__bridge CFURLRef)url);
    if (!doc) return NULL;
    CGImageRef image = NULL;
    CGPDFPageRef page = CGPDFDocumentIsUnlocked(doc) && number <= CGPDFDocumentGetNumberOfPages(doc)
        ? CGPDFDocumentGetPage(doc, number) : NULL;
    if (page) {
        CGRect crop = CGRectIntersection(CGPDFPageGetBoxRect(page, kCGPDFCropBox), CGPDFPageGetBoxRect(page, kCGPDFMediaBox));
        double w = CGRectGetWidth(crop), h = CGRectGetHeight(crop);
        if (!CGRectIsNull(crop) && isfinite(w) && isfinite(h) && w > 0 && h > 0) {
            double scale = fmin(3.0, maxEdge / fmax(w, h));
            size_t cols = (size_t)fmax(1.0, round(w * scale)), rows = (size_t)fmax(1.0, round(h * scale));
            if (CGPDFPageGetRotationAngle(page) % 180) { size_t t = cols; cols = rows; rows = t; }
            CGColorSpaceRef color = CGColorSpaceCreateDeviceRGB();
            CGContextRef ctx = CGBitmapContextCreate(NULL, cols, rows, 8, 0, color, (CGBitmapInfo)kCGImageAlphaNoneSkipLast);
            CGColorSpaceRelease(color);
            if (ctx) {
                CGRect pixels = CGRectMake(0, 0, cols, rows);
                CGContextSetRGBFillColor(ctx, 1, 1, 1, 1);
                CGContextFillRect(ctx, pixels);
                CGContextConcatCTM(ctx, CGPDFPageGetDrawingTransform(page, kCGPDFCropBox, pixels, 0, true));
                CGContextClipToRect(ctx, crop);
                CGContextDrawPDFPage(ctx, page);
                image = CGBitmapContextCreateImage(ctx);
                CGContextRelease(ctx);
            }
        }
    }
    CGPDFDocumentRelease(doc);
    return image;
}

// stdout carries only UTF-8 recognition results. Nonzero exits expose no source paths or content.
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 3) return 2;
        NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[2]]];
        CGImageRef image;
        if (!strcmp(argv[1], "photo")) {
            BOOL tooLarge = NO;
            image = photo(url, &tooLarge);
            if (tooLarge) return 7;
        } else {
            char *end = NULL;
            long number = strtol(argv[1], &end, 10);
            if (end == argv[1] || *end != '\0' || number < 1 || number > 10000) return 2;
            image = pdfPage(url, (size_t)number);
        }
        if (!image) return 3;
        VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
        request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        request.usesLanguageCorrection = NO;
        if (@available(macOS 13, *)) request.automaticallyDetectsLanguage = YES;
        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
        BOOL ok = [handler performRequests:@[request] error:nil];
        CGImageRelease(image);
        if (!ok) return 4;
        NSMutableArray<NSString *> *lines = [NSMutableArray array];
        NSUInteger chars = 0;
        for (VNRecognizedTextObservation *line in request.results) {
            NSString *text = [line topCandidates:1].firstObject.string;
            if (!text.length) continue;
            chars += text.length + (lines.count ? 1 : 0);
            if (chars > 32000) return 5;
            [lines addObject:text];
        }
        NSData *bytes = [[lines componentsJoinedByString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
        return bytes.length && fwrite(bytes.bytes, 1, bytes.length, stdout) != bytes.length ? 6 : 0;
    }
}
