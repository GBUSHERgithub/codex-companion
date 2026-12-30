param([Parameter(Mandatory=$true)][string]$IconFile,[Parameter(Mandatory=$true)][string]$BitmapFile)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$image=[Drawing.Bitmap]::new(328,628,[Drawing.Imaging.PixelFormat]::Format24bppRgb)
$g=[Drawing.Graphics]::FromImage($image)
$g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$rect=[Drawing.Rectangle]::new(0,0,328,628)
$brush=[Drawing.Drawing2D.LinearGradientBrush]::new($rect,[Drawing.Color]::FromArgb(45,55,110),[Drawing.Color]::FromArgb(10,16,41),70.0)
$g.FillRectangle($brush,$rect)
$ring=[Drawing.Pen]::new([Drawing.Color]::FromArgb(45,148,201,255),1.8)
$center=250
foreach($radius in @(102,120,142,168,199,236,280,333,395,468)) {
  $g.DrawEllipse($ring,(164-$radius),($center-$radius),(2*$radius),(2*$radius))
}
$icon=[Drawing.Icon]::new($IconFile,256,256)
$mark=$icon.ToBitmap()
$g.DrawImage($mark,77,($center-87),174,174)
$font=[Drawing.Font]::new('Segoe UI',28,[Drawing.FontStyle]::Bold,[Drawing.GraphicsUnit]::Pixel)
$small=[Drawing.Font]::new('Segoe UI',21,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
$style=[Drawing.StringFormat]::new()
$style.Alignment=[Drawing.StringAlignment]::Center
$g.DrawString('Companion',$font,[Drawing.Brushes]::White,164,505,$style)
$ink=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(171,200,255))
$g.DrawString('DEMO   /   1.0.0',$small,$ink,164,546,$style)
$image.Save($BitmapFile,[Drawing.Imaging.ImageFormat]::Bmp)
foreach ($thing in $mark,$icon,$font,$small,$brush,$ring,$style,$ink,$g,$image) {$thing.Dispose()}
